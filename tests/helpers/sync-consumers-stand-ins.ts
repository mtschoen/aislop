import fs from "node:fs";
import path from "node:path";

// Shell-function stand-ins that tests/helpers/sync-consumers-harness.ts writes
// into the BASH_ENV file of each sync_consumers.sh run. They run inside the
// script's own bash process, so a call costs at most the script's own
// command-substitution fork instead of a fresh bash per call.

// Minimal stand-in for the Gitea REST API used by sync_consumers.sh. Every call
// site runs it inside $(...), and it only returns, so it never ends the script.
export const FAKE_CURL_FUNCTION = String.raw`curl() {
	local method=GET out="" write_format="" url="" data="" status=200 failure=0 body=""
	local auth=no file
	while [ $# -gt 0 ]; do
		case "$1" in
		-X) method="$2"; shift 2 ;;
		-o) out="$2"; shift 2 ;;
		-w) write_format="$2"; shift 2 ;;
		--data-binary) data="$2"; shift 2 ;;
		-H|--header) case "$2" in [Aa]uthorization:*) auth=yes ;; esac; shift 2 ;;
		-*) shift ;;
		*) url="$1"; shift ;;
		esac
	done
	echo "$method $url $data" >>"$FAKE_REQUEST_LOG"
	case "$FAKE_FAILURE_OPERATION $method $url" in
	"label-lookup GET "*/schoen/consumer/labels\?*) failure=1 ;;
	"label-create POST "*/schoen/consumer/labels) failure=1 ;;
	"label-apply POST "*/schoen/consumer/issues/*/labels) failure=1 ;;
	"merge POST "*/schoen/consumer/pulls/*/merge) failure=1 ;;
	esac
	if [ "$failure" = "1" ]; then
		if [ "$FAKE_FAILURE_MODE" = "transport" ]; then
			echo "simulated $FAKE_FAILURE_OPERATION transport failure" >&2
			return 7
		fi
		status=500
		body='{"message":"simulated failure"}'
	else
		case "$method $url" in
		"GET "*/api/v1/user) status="$FAKE_USER_STATUS"; body="$FAKE_USER_JSON" ;;
		"GET "*/users/*) body='{"id":1}' ;;
		"GET "*/repos/search*)
			if [ "$FAKE_TWO_CONSUMERS" = "1" ]; then
				body='{"data":[{"name":"consumer","default_branch":"main","clone_url":"http://gitea.test/schoen/consumer.git"},{"name":"consumer-two","default_branch":"main","clone_url":"http://gitea.test/schoen/consumer-two.git"}]}'
			else
				body='{"data":[{"name":"consumer","default_branch":"main","clone_url":"http://gitea.test/schoen/consumer.git"}]}'
			fi
			;;
		"GET "*/contents/.aislop/fork-commit*) body="{\"content\":\"$FAKE_PIN_CONTENT\"}" ;;
		"GET "*/contents/.aislop/fork-archive-digests*)
			if [ -n "$FAKE_DIGEST_CONTENT" ]; then
				body="{\"content\":\"$FAKE_DIGEST_CONTENT\"}"
			else
				status=404
			fi
			;;
		"GET http://gitea.test/api/packages/schoen/generic/aislop/$FAKE_ARCHIVE_PIN/"*)
			file="$(basename "$url")"
			printf 'archive %s authorization=%s\n' "$file" "$auth" >>"$FAKE_REQUEST_LOG"
			case " $FAKE_ARCHIVE_FILES " in
			*" $file "*) body="fixture bytes for $file" ;;
			*) status=404 ;;
			esac
			if [ "$file" = "$FAKE_ARCHIVE_FAILURE_FILE" ]; then
				case "$FAKE_ARCHIVE_FAILURE_MODE" in
				404) status=404 ;;
				transport) return 7 ;;
				empty) body="" ;;
				esac
			fi
			;;
		"GET "*/pulls?state=open*) body="[{\"number\":7,\"title\":\"$FAKE_PR_TITLE\",\"head\":{\"ref\":\"chore/aislop-pin-bump\"},\"base\":{\"ref\":\"main\"}}]" ;;
		"POST "*/pulls) status="$FAKE_PR_CREATE_STATUS"; body='{"number":7,"html_url":"http://gitea.test/schoen/consumer/pulls/7"}' ;;
		"GET "*/labels\?*) if [ "$FAKE_LABEL_EXISTS" = "1" ]; then body='[{"id":9,"name":"auto-bump"}]'; else body='[{"id":5,"name":"bug"}]'; fi ;;
		"POST "*/issues/*/labels) body='[]' ;;
		"POST "*/labels) status=201; body='{"id":77,"name":"auto-bump"}' ;;
		"GET "*/branches/main) status="$FAKE_BRANCH_STATUS"; body="$FAKE_BRANCH" ;;
		"POST "*/pulls/7/merge) status=201; body='{}' ;;
		"PATCH "*/pulls/7) body='{"html_url":"http://gitea.test/schoen/consumer/pulls/7"}' ;;
		*) status=404; body='{}' ;;
		esac
	fi
	if [ -n "$out" ]; then printf '%s' "$body" >"$out"; else printf '%s' "$body"; fi
	if [ -n "$write_format" ]; then printf '%s' "$status"; fi
	return 0
}
`;

// Moves a ref in the bare remote once, just before the script's unshallow fetch
// or push, to simulate a concurrent writer; every call then runs the real git.
export const fakeGitFunction = [
	"git() {",
	'\tcase " $* " in',
	'\t*" fetch --quiet --unshallow "*)',
	'\t\tif [ -n "$FAKE_BEFORE_UNSHALLOW_REF" ] && [ -f "$FAKE_HOOK_ONCE" ]; then',
	'\t\t\trm -f "$FAKE_HOOK_ONCE"',
	'\t\t\tcommand git -C "$FAKE_BARE_DIR" update-ref "$FAKE_BEFORE_UNSHALLOW_REF" "$FAKE_BEFORE_UNSHALLOW_SHA"',
	"\t\tfi",
	"\t\t;;",
	'\t*" push "*)',
	'\t\tif [ -n "$FAKE_BEFORE_PUSH_REF" ] && [ -f "$FAKE_HOOK_ONCE" ]; then',
	'\t\t\trm -f "$FAKE_HOOK_ONCE"',
	'\t\t\tcommand git -C "$FAKE_BARE_DIR" update-ref "$FAKE_BEFORE_PUSH_REF" "$FAKE_BEFORE_PUSH_SHA"',
	"\t\tfi",
	"\t\t;;",
	"\tesac",
	'\tcommand git "$@"',
	"}",
	"",
].join("\n");

// Windows jq translates newlines to CRLF, which the script's numeric tests and
// base64 decode cannot read. Its --binary flag restores LF output; Linux and
// macOS jq need no wrapper, so this returns an empty definition there.
export const windowsJqFunction = (): string => {
	if (process.platform !== "win32") return "";
	const located = (process.env.PATH ?? "")
		.split(path.delimiter)
		.map((directory) => path.join(directory, "jq.exe"))
		.find((candidate) => fs.existsSync(candidate));
	if (!located) return "";
	return `jq() {\n\t"${located.replaceAll("\\", "/")}" --binary "$@"\n}\n`;
};
