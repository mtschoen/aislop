#!/usr/bin/env bash
# Fan out an aislop fork pin and archive digests to every consumer repository
# on the fleet Gitea instance. Invoked by publish-scanner.yml after all three
# archives publish, or manually by sync-consumers.yml.
#
# Required one-time setup (not performed by this script): create an Actions
# secret named AISLOP_SYNC_TOKEN on this repository holding a Gitea personal
# access token for the claude-code bot, scoped at least write:repository and
# read:repository. claude-code must also be a write collaborator on every
# consumer repository this script updates, or repos/search will not surface
# private ones and the push/PR-create calls below will 403.
#
# Convention: a consumer repo opts in by carrying a file
# .aislop/fork-commit on its default branch containing exactly the 40-char
# sha of the aislop fork commit its CI is pinned to. A repo without that
# file is not a consumer and is skipped silently. A bump writes the pin and
# .aislop/fork-archive-digests together, after downloading all three archives.
#
# When the pin-bump branch is absent or holds only pin-bump commits,
# update_consumer rebuilds it from the default branch and force-pushes; an
# already-open PR then has its title and body refreshed to match the new sha.
# When the branch holds any other commit (fixes added so the new pin passes
# the consumer's gate), it commits the new pin on top and pushes without
# --force, leaving the open PR's title and body alone. The run summary names
# the path ("rebuild" or "append") taken for each consumer.
#
# Every pull request this script opens or refreshes, on both the rebuild and
# append paths, is labeled `auto-bump` (created per repo on first use) and
# asked to merge its current head once all "*" checks pass (squash, delete
# branch; re-requested whenever the head moves). Gitea ignores head_commit_id
# when scheduling auto-merge, so the request does not pin the later merge to
# the pushed head. Auto-merge is requested only when the base branch requires
# all status checks (enable_status_check with the "*" context), because Gitea would otherwise
# merge immediately or as soon as a few named checks pass; any other repo is
# recorded as "auto-merge skipped". A failed label or merge
# call is a "warning" row in the summary, never a failure of the fan-out. The
# helpers live in scripts/auto_bump_pull_request.sh.
#
# Usage: sync_consumers.sh <new-sha>
# Required env: GITEA_TOKEN
# Optional env: GITEA_URL (default https://gitea.fleet.sticktoitive.net),
#               GITEA_OWNER (default schoen), SELF_REPO (default aislop),
#               ARCHIVE_PACKAGE (default aislop)

set -u
set -o pipefail

NEW_SHA="${1:?usage: sync_consumers.sh <new-sha>}"
GITEA_URL="${GITEA_URL:-https://gitea.fleet.sticktoitive.net}"
GITEA_OWNER="${GITEA_OWNER:-schoen}"
SELF_REPO="${SELF_REPO:-aislop}"
ARCHIVE_PACKAGE="${ARCHIVE_PACKAGE:-aislop}"
# Filename order is also the on-disk digest manifest order.
ARCHIVE_FILES=(aislop-darwin-arm64.tar.gz aislop-linux-x64.tar.gz aislop-windows-x64.zip)
: "${GITEA_TOKEN:?GITEA_TOKEN env var is required}"

for tool in curl git jq base64 cmp; do
	if ! command -v "$tool" >/dev/null 2>&1; then
		echo "sync_consumers.sh: required tool '$tool' not found on PATH" >&2
		exit 1
	fi
done
if ! command -v sha256sum >/dev/null 2>&1 && ! command -v shasum >/dev/null 2>&1; then
	echo "sync_consumers.sh: required tool 'sha256sum' or 'shasum' not found on PATH" >&2
	exit 1
fi

SCRIPT_DIRECTORY="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
# shellcheck source=./auto_bump_pull_request.sh
source "$SCRIPT_DIRECTORY/auto_bump_pull_request.sh"

BRANCH="chore/aislop-pin-bump"
SHORT_SHA="${NEW_SHA:0:12}"
SCRATCH="$(mktemp -d)" || exit 1
trap 'rm -rf "$SCRATCH"' EXIT

auth_header="Authorization: token $GITEA_TOKEN"
attempted=0
failed=0
BOT_LOGIN=""
BOT_EMAIL=""
declare -a SUMMARY

record() {
	# record <repo> <result> <detail>. Never pass a credential-bearing URL
	# here; detail lines get printed in the workflow log.
	SUMMARY+=("$(printf '%-28s %-18s %s' "$1" "$2" "$3")")
}

authed_url() {
	# authed_url <clone_url>: embed claude-code:GITEA_TOKEN as basic-auth
	# credentials in a git-smart-HTTP URL. The REST API accepts an
	# `Authorization: token` header, but that is an API-only convention;
	# git's own HTTP transport wants credentials in the URL (or a
	# credential helper), so clone/push use this form instead.
	local url="$1"
	local scheme="${url%%://*}"
	local rest="${url#*://}"
	printf '%s://claude-code:%s@%s' "$scheme" "$GITEA_TOKEN" "$rest"
}

resolve_bot_identity() {
	# resolve_bot_identity: read the token owner's login and primary email from
	# GET /api/v1/user into BOT_LOGIN and BOT_EMAIL, so bump commits are
	# authored with an email Gitea maps to that account (author.login set).
	# Returns 1 when either field is missing; there is no fallback identity.
	local response status
	response="$SCRATCH/bot_user.json"
	status="$(curl -sS -o "$response" -w '%{http_code}' -H "$auth_header" \
		"$GITEA_URL/api/v1/user")" || return 1
	[ "$status" = "200" ] || return 1
	BOT_LOGIN="$(jq -r '.login // empty' "$response" 2>/dev/null)" || return 1
	BOT_EMAIL="$(jq -r '.email // empty' "$response" 2>/dev/null)" || return 1
	[ -n "$BOT_LOGIN" ] && [ -n "$BOT_EMAIL" ]
}

resolve_owner_uid() {
	local body
	body="$(curl -sSf -H "$auth_header" "$GITEA_URL/api/v1/users/$GITEA_OWNER")" || return 1
	printf '%s' "$body" | jq -r '.id // empty'
}

sha256_file() {
	local output digest
	if command -v sha256sum >/dev/null 2>&1; then
		output="$(sha256sum <"$1")" || return 1
	else
		output="$(shasum -a 256 <"$1")" || return 1
	fi
	digest="$(printf '%s' "${output%% *}" | tr 'A-F' 'a-f')"
	[[ "$digest" =~ ^[0-9a-f]{64}$ ]] || return 1
	printf '%s' "$digest"
}

fetch_archive_digests() {
	local filename archive status digest error
	local package_url="$GITEA_URL/api/packages/$GITEA_OWNER/generic/$ARCHIVE_PACKAGE/$NEW_SHA"
	for filename in "${ARCHIVE_FILES[@]}"; do
		archive="$SCRATCH/$filename"
		# No API token or user curl configuration on the anonymous read path.
		if ! status="$(curl -q -sS -o "$archive" -w '%{http_code}' "$package_url/$filename")"; then
			error="transport failure"
		elif [ "$status" != 200 ]; then
			error="HTTP $status"
		elif [ ! -s "$archive" ]; then
			error="empty response (HTTP $status)"
		elif ! digest="$(sha256_file "$archive")"; then
			error="SHA-256 failed after HTTP $status"
		else
			printf '%s  %s\n' "$digest" "$filename" >>"$SCRATCH/fork-archive-digests" || return 1
			rm -f "$archive" || return 1
			continue
		fi
		printf 'sync_consumers.sh: archive %s for %s: %s\n' "$filename" "$NEW_SHA" "$error" >&2
		return 1
	done
}

list_consumer_candidates() {
	# Print "name<TAB>default_branch<TAB>clone_url" for every repo owned by
	# GITEA_OWNER, paginating repos/search until a short page is returned.
	local page=1
	local limit=50
	while :; do
		local body
		body="$(curl -sSf -H "$auth_header" \
			"$GITEA_URL/api/v1/repos/search?uid=$OWNER_UID&exclusive=true&limit=$limit&page=$page")" || return 1
		local count
		count="$(printf '%s' "$body" | jq -r '.data | length // empty' 2>/dev/null)" || return 1
		case "$count" in
		'' | *[!0-9]*) return 1 ;;
		esac
		[ "$count" -eq 0 ] && break
		printf '%s' "$body" | jq -r '.data[] | [.name, .default_branch, .clone_url] | @tsv' || return 1
		[ "$count" -lt "$limit" ] && break
		page=$((page + 1))
	done
}

fetch_current_pin() {
	# fetch_current_pin <repo> <default_branch>
	# Echoes the current pinned sha and returns 0, or returns 2 if the repo
	# is not a consumer (no .aislop/fork-commit file), or 1 on any other
	# fetch failure.
	local repo="$1" branch="$2"
	local body_file="$SCRATCH/contents.json"
	local status
	status="$(curl -sS -o "$body_file" -w '%{http_code}' -H "$auth_header" \
		"$GITEA_URL/api/v1/repos/$GITEA_OWNER/$repo/contents/.aislop/fork-commit?ref=$branch")"
	if [ "$status" = "404" ]; then
		return 2
	fi
	if [ "$status" != "200" ]; then
		return 1
	fi
	jq -r '.content' "$body_file" | tr -d '\n' | base64 -d | tr -d '[:space:]'
}

consumer_digests_match() {
	# 0: same bytes; 1: missing or different; 2: could not read/compare.
	local repo="$1" branch="$2" status
	local body_file="$SCRATCH/contents.json" decoded="$SCRATCH/current-digests"
	status="$(curl -sS -o "$body_file" -w '%{http_code}' -H "$auth_header" \
		"$GITEA_URL/api/v1/repos/$GITEA_OWNER/$repo/contents/.aislop/fork-archive-digests?ref=$branch")" || return 2
	case "$status" in
	404) return 1 ;;
	200) jq -er '.content | strings' "$body_file" | tr -d '\n' | base64 -d >"$decoded" || return 2 ;;
	*) return 2 ;;
	esac
	cmp -s "$decoded" "$SCRATCH/fork-archive-digests"
}

find_open_pull_request_number() {
	# find_open_pull_request_number <repo> <base_branch>
	# Echoes the number of the open pull request whose head branch is BRANCH
	# and base branch is <base_branch>. Lists open PRs (paginated) and filters
	# with jq instead of relying on a by-base-head lookup endpoint, since the
	# list+filter form works on every Gitea version. Returns 1 if no matching
	# PR is found or the list cannot be read.
	local repo="$1" base_branch="$2"
	local list_file="$SCRATCH/open_prs.json"
	local page=1
	local limit=50
	local number=""
	local list_status count

	while :; do
		list_status="$(curl -sS -o "$list_file" -w '%{http_code}' -H "$auth_header" \
			"$GITEA_URL/api/v1/repos/$GITEA_OWNER/$repo/pulls?state=open&limit=$limit&page=$page")"
		if [ "$list_status" != "200" ]; then
			return 1
		fi

		count="$(jq -r 'if type == "array" then length else empty end' "$list_file" 2>/dev/null)" || return 1
		case "$count" in
		'' | *[!0-9]*) return 1 ;;
		esac
		[ "$count" -eq 0 ] && break

		number="$(jq -r --arg head "$BRANCH" --arg base "$base_branch" '[.[] | select(.head.ref == $head and .base.ref == $base)][0].number // empty' "$list_file" 2>/dev/null)" || return 1
		if [ -n "$number" ]; then
			break
		fi

		[ "$count" -lt "$limit" ] && break
		page=$((page + 1))
	done

	if [ -z "$number" ]; then
		return 1
	fi
	printf '%s' "$number"
}

refresh_pull_request_text() {
	# refresh_pull_request_text <repo> <number> <title> <body>
	# PATCHes the pull request's title and body to the given values. Echoes
	# the PR html_url on success and returns 1 if the PATCH does not succeed.
	local repo="$1" number="$2" title="$3" body="$4"
	local patch_body patch_response patch_status
	patch_body="$(jq -n --arg title "$title" --arg body "$body" '{title: $title, body: $body}')"
	patch_response="$SCRATCH/pr_patch_response.json"
	patch_status="$(curl -sS -o "$patch_response" -w '%{http_code}' -X PATCH -H "$auth_header" -H "Content-Type: application/json" --data-binary "$patch_body" "$GITEA_URL/api/v1/repos/$GITEA_OWNER/$repo/pulls/$number")"

	case "$patch_status" in
	200 | 201)
		jq -r '.html_url // empty' "$patch_response"
		return 0
		;;
	*)
		return 1
		;;
	esac
}

branch_has_only_pin_commits() {
	# branch_has_only_pin_commits <repo_dir> <default_branch>
	# Returns 0 when every commit reachable from origin/BRANCH but not from
	# origin/<default_branch> is a plain (non-merge) commit touching only
	# .aislop/fork-commit and/or .aislop/fork-archive-digests, or when there is
	# no such commit. Returns 1 for other commits, 2 for unreadable history.
	local repo_dir="$1" default_branch="$2"
	local range="origin/$default_branch..origin/$BRANCH"
	local merges commits commit files file

	merges="$(git -C "$repo_dir" rev-list --min-parents=2 "$range")" || return 2
	[ -n "$merges" ] && return 1
	commits="$(git -C "$repo_dir" rev-list "$range")" || return 2
	for commit in $commits; do
		files="$(git -C "$repo_dir" diff-tree --no-commit-id --name-only --no-renames -r --root "$commit")" || return 2
		[ -n "$files" ] || return 1
		while IFS= read -r file; do
			case "$file" in
			.aislop/fork-commit | .aislop/fork-archive-digests) ;;
			*) return 1 ;;
			esac
		done <<<"$files"
	done
	return 0
}

update_consumer() {
	# update_consumer <repo> <default_branch> <clone_url>
	# Two paths, named in the run summary:
	#   rebuild: BRANCH is absent, or carries only pin-bump commits. Rebuild it
	#            from the default branch and force-push.
	#   append:  BRANCH carries any other commit (fixes added so the new pin
	#            passes the consumer's gate). Commit the pin on top of the
	#            existing tip and push WITHOUT --force; the open pull request's
	#            title and body are left alone.
	local repo="$1" branch="$2" clone_url="$3"
	local repo_dir="$SCRATCH/$repo"
	rm -rf "$repo_dir"

	local push_url
	push_url="$(authed_url "$clone_url")"

	if ! git clone --quiet --depth 1 --branch "$branch" "$push_url" "$repo_dir" >/dev/null 2>&1; then
		record "$repo" "failed" "clone of $branch failed"
		return 1
	fi

	local path="rebuild" remote_heads expected_branch_tip=""
	if ! remote_heads="$(git -C "$repo_dir" ls-remote --heads origin "refs/heads/$BRANCH" 2>/dev/null)"; then
		record "$repo" "failed" "could not look up $BRANCH on the remote"
		return 1
	fi
	if [ -n "$remote_heads" ]; then
		if [ "$(git -C "$repo_dir" rev-parse --is-shallow-repository)" = "true" ]; then
			git -C "$repo_dir" fetch --quiet --unshallow origin >/dev/null 2>&1 || {
				record "$repo" "failed" "could not fetch history of $branch"
				return 1
			}
		fi
		if ! git -C "$repo_dir" fetch --quiet origin "+refs/heads/$BRANCH:refs/remotes/origin/$BRANCH" >/dev/null 2>&1; then
			record "$repo" "failed" "could not fetch existing $BRANCH"
			return 1
		fi
		expected_branch_tip="$(git -C "$repo_dir" rev-parse "refs/remotes/origin/$BRANCH")"
		branch_has_only_pin_commits "$repo_dir" "$branch"
		case $? in
		0) path="rebuild" ;;
		1) path="append" ;;
		*)
			record "$repo" "failed" "could not inspect commits on $BRANCH"
			return 1
			;;
		esac
	fi

	local pin_commit_message="chore: bump aislop fork pin to $SHORT_SHA"
	local nothing_to_commit=0
	(
		cd "$repo_dir" || exit 1
		git config user.name "$BOT_LOGIN"
		git config user.email "$BOT_EMAIL"
		if [ "$path" = "append" ]; then
			git checkout --quiet -B "$BRANCH" "origin/$BRANCH" || exit 1
		else
			git checkout --quiet -B "$BRANCH" "origin/$branch" || exit 1
		fi
		# Do not follow links from a consumer checkout when writing pin files.
		[[ ! -L .aislop && ! -L .aislop/fork-commit && ! -L .aislop/fork-archive-digests ]] || exit 1
		mkdir -p .aislop || exit 1
		printf '%s\n' "$NEW_SHA" >.aislop/fork-commit || exit 1
		cat "$SCRATCH/fork-archive-digests" >.aislop/fork-archive-digests || exit 1
		git add .aislop/fork-commit .aislop/fork-archive-digests || exit 1
		if [ "$path" = "append" ] && git diff --cached --quiet; then
			exit 3
		fi
		git commit --quiet -m "$pin_commit_message"
	)
	case $? in
	0) ;;
	3) nothing_to_commit=1 ;;
	*)
		record "$repo" "failed" "local commit failed"
		return 1
		;;
	esac

	if [ "$path" = "append" ]; then
		if [ "$nothing_to_commit" -eq 0 ] && ! git -C "$repo_dir" push --quiet "$push_url" "HEAD:refs/heads/$BRANCH" >/dev/null 2>&1; then
			record "$repo" "failed" "path=append: push to $BRANCH rejected (non-fast-forward or error), not retried with force"
			return 1
		fi
	elif ! git -C "$repo_dir" push --quiet --force-with-lease="refs/heads/$BRANCH:$expected_branch_tip" "$push_url" "HEAD:refs/heads/$BRANCH" >/dev/null 2>&1; then
		record "$repo" "failed" "path=rebuild: force-push to $BRANCH failed"
		return 1
	fi

	local pushed_head_sha
	pushed_head_sha="$(git -C "$repo_dir" rev-parse HEAD)"

	local pr_title pr_body_text pr_body pr_status pr_response label_id
	pr_title="chore: bump aislop fork pin to $SHORT_SHA"
	pr_body_text="Automated update of .aislop/fork-commit to $NEW_SHA and .aislop/fork-archive-digests to its published archive digests."
	label_id="$(ensure_auto_bump_label_id "$repo")" || label_id=""
	if [ -n "$label_id" ]; then
		pr_body="$(jq -cn --arg title "$pr_title" --arg head "$BRANCH" --arg base "$branch" --arg body "$pr_body_text" --argjson label_id "$label_id" '{title: $title, head: $head, base: $base, body: $body, labels: [$label_id]}')"
	else
		pr_body="$(jq -cn --arg title "$pr_title" --arg head "$BRANCH" --arg base "$branch" --arg body "$pr_body_text" '{title: $title, head: $head, base: $base, body: $body}')"
	fi
	pr_response="$SCRATCH/pr_response.json"
	pr_status="$(curl -sS -o "$pr_response" -w '%{http_code}' -X POST \
		-H "$auth_header" -H "Content-Type: application/json" \
		--data-binary "$pr_body" \
		"$GITEA_URL/api/v1/repos/$GITEA_OWNER/$repo/pulls")"

	case "$pr_status" in
	200 | 201)
		record "$repo" "updated" "path=$path: PR opened ($(jq -r '.html_url // "no url"' "$pr_response"))"
		finalize_pull_request "$repo" "$branch" "$(jq -r '.number // empty' "$pr_response")" "$pushed_head_sha"
		return 0
		;;
	409)
		local open_number
		open_number="$(find_open_pull_request_number "$repo" "$branch")" || open_number=""
		if [ "$path" = "append" ]; then
			if [ "$nothing_to_commit" -eq 1 ]; then
				record "$repo" "updated" "path=append: $BRANCH already carries the new pin, nothing pushed, open PR left alone"
			else
				record "$repo" "updated" "path=append: pin commit pushed (fast-forward), open PR title/body left alone"
			fi
			finalize_pull_request "$repo" "$branch" "$open_number" "$pushed_head_sha"
			return 0
		fi
		local refreshed_url
		if [ -n "$open_number" ] && refreshed_url="$(refresh_pull_request_text "$repo" "$open_number" "$pr_title" "$pr_body_text")"; then
			record "$repo" "updated" "path=rebuild: PR already open, force-push and title/body refreshed (${refreshed_url:-no url})"
			finalize_pull_request "$repo" "$branch" "$open_number" "$pushed_head_sha"
			return 0
		fi
		record "$repo" "failed" "PR already open but title/body refresh failed"
		return 1
		;;
	*)
		record "$repo" "failed" "PR create returned $pr_status"
		return 1
		;;
	esac
}

process_repo() {
	local repo="$1" branch="$2" clone_url="$3"
	[ "$repo" = "$SELF_REPO" ] && return 0

	local current_sha
	current_sha="$(fetch_current_pin "$repo" "$branch")"
	local rc=$?
	if [ "$rc" -eq 2 ]; then
		return 0 # not a consumer, skip silently
	fi
	if [ "$rc" -ne 0 ]; then
		attempted=$((attempted + 1))
		failed=$((failed + 1))
		record "$repo" "failed" "could not read .aislop/fork-commit"
		return 0
	fi
	if [ "$current_sha" = "$NEW_SHA" ]; then
		consumer_digests_match "$repo" "$branch"
		case $? in
		0) record "$repo" "skipped" "already pinned to $SHORT_SHA with matching archive digests"; return 0 ;;
		1) ;;
		*)
			attempted=$((attempted + 1))
			failed=$((failed + 1))
			record "$repo" "failed" "could not read .aislop/fork-archive-digests"
			return 0
			;;
		esac
	fi

	attempted=$((attempted + 1))
	if ! update_consumer "$repo" "$branch" "$clone_url"; then
		failed=$((failed + 1))
	fi
}

if ! OWNER_UID="$(resolve_owner_uid)" || [ -z "$OWNER_UID" ]; then
	echo "sync_consumers.sh: could not resolve a Gitea user id for owner '$GITEA_OWNER'" >&2
	exit 1
fi

if ! resolve_bot_identity; then
	echo "sync_consumers.sh: could not read the token owner's login and email from $GITEA_URL/api/v1/user; refusing to author bump commits without an identity Gitea can attribute" >&2
	exit 1
fi

fetch_archive_digests || exit 1

if ! candidates="$(list_consumer_candidates)"; then
	echo "sync_consumers.sh: failed to list consumer candidate repositories from Gitea" >&2
	exit 1
fi
if [ -z "$candidates" ]; then
	echo "sync_consumers.sh: repos/search returned no repos for owner $GITEA_OWNER" >&2
	exit 1
fi

while IFS=$'\t' read -r name default_branch clone_url; do
	[ -z "$name" ] && continue
	process_repo "$name" "$default_branch" "$clone_url"
done <<<"$candidates"

echo
echo "sync-consumers summary for sha $NEW_SHA:"
printf '%-28s %-18s %s\n' "REPO" "RESULT" "DETAIL"
for row in "${SUMMARY[@]}"; do
	echo "$row"
done

if [ "$attempted" -gt 0 ] && [ "$failed" -eq "$attempted" ]; then
	echo "sync_consumers.sh: every attempted repo ($attempted) failed" >&2
	exit 1
fi

exit 0
