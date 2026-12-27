import { describe, expect } from "vitest";
import {
	BRANCH,
	bareGit,
	commitFile,
	git,
	it,
	pushBranch,
	registerSyncConsumersFixture,
	runSync,
	workDir,
} from "./helpers/sync-consumers-harness.js";

registerSyncConsumersFixture();

describe("sync_consumers.sh auto-bump label and guarded auto-merge", {
	tags: ["OsSpecific"],
}, () => {
	const seedFixBranch = (): void => {
		git(workDir, "checkout", "-q", "-b", BRANCH);
		commitFile("src/fix.txt", "fix\n", "fix: consumer fix");
		pushBranch();
	};

	it("labels with the existing label and sends the new head sha in the auto-merge payload on the append path", () => {
		seedFixBranch();

		const result = runSync();

		expect(result.status).toBe(0);
		expect(result.output).toContain("path=append");
		expect(result.requests).toContain('issues/7/labels {"labels":[9]}');
		expect(result.requests).not.toMatch(/POST \S+\/consumer\/labels /);
		const mergeRequest =
			result.requests.split("\n").find((line) => line.includes("pulls/7/merge")) ?? "";
		expect(JSON.parse(mergeRequest.slice(mergeRequest.indexOf("{")))).toEqual({
			Do: "squash",
			merge_when_checks_succeed: true,
			delete_branch_after_merge: true,
			head_commit_id: bareGit("rev-parse", BRANCH),
		});
		expect(result.output).toContain("auto-merge requested");
	});

	it("includes an existing label id in the pull request creation payload", () => {
		const result = runSync({ prCreateStatus: 201 });

		expect(result.status).toBe(0);
		const labelLookup = result.requests.search(/GET \S+\/consumer\/labels\?/);
		const pullCreate = result.requests.search(/POST \S+\/consumer\/pulls /);
		expect(labelLookup).toBeGreaterThanOrEqual(0);
		expect(pullCreate).toBeGreaterThan(labelLookup);
		expect(result.requests).toMatch(/POST \S+\/consumer\/pulls \{[^\n]*"labels":\[9\]/);
	});

	it("creates the label when the repo lacks it and requests auto-merge for a newly opened pull request", () => {
		const result = runSync({ prCreateStatus: 201, labelExists: false });

		expect(result.status).toBe(0);
		expect(result.output).toContain("path=rebuild: PR opened");
		expect(result.requests).toMatch(/POST \S+\/consumer\/labels \{"name":"auto-bump"/);
		expect(result.requests).toContain(
			"Opened by an automatic dependency bump; merges itself on green CI",
		);
		expect(result.requests).toContain('issues/7/labels {"labels":[77]}');
		expect(result.requests).toMatch(/POST \S+\/consumer\/pulls \{[^\n]*"labels":\[77\]/);
		const labelCreate = result.requests.search(/POST \S+\/consumer\/labels /);
		const pullCreate = result.requests.search(/POST \S+\/consumer\/pulls /);
		expect(labelCreate).toBeGreaterThanOrEqual(0);
		expect(pullCreate).toBeGreaterThan(labelCreate);
		expect(result.requests).toContain(`"head_commit_id":"${bareGit("rev-parse", BRANCH)}"`);
	});

	it("re-requests auto-merge with the rebuilt head when an open pull request is refreshed", () => {
		git(workDir, "checkout", "-q", "-b", BRANCH);
		commitFile(
			".aislop/fork-commit",
			`${"c".repeat(40)}\n`,
			"chore: bump aislop fork pin to cccccccccccc",
		);
		pushBranch();
		const staleTip = bareGit("rev-parse", BRANCH);

		const result = runSync();

		expect(result.output).toContain("path=rebuild: PR already open");
		expect(bareGit("rev-parse", BRANCH)).not.toBe(staleTip);
		expect(result.requests).toContain('issues/7/labels {"labels":[9]}');
		expect(result.requests).toContain(`"head_commit_id":"${bareGit("rev-parse", BRANCH)}"`);
	});

	it.each(["named-checks-only", "checks-disabled", "unreadable"] as const)(
		"skips auto-merge and records it when the base branch is %s",
		(branch) => {
			const result = runSync({ prCreateStatus: 201, branch });

			expect(result.status).toBe(0);
			expect(result.output).toContain("auto-merge skipped");
			if (branch !== "unreadable") {
				expect(result.output).toContain("main does not require all status checks (*)");
			}
			expect(result.requests).toContain("issues/7/labels");
			expect(result.requests).not.toContain("/merge");
			expect(result.requests).not.toContain("branch_protections");
		},
	);
});
