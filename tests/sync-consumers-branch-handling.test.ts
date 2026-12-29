import fs from "node:fs";
import path from "node:path";
import { describe, expect } from "vitest";
import {
	BRANCH,
	bareGit,
	commitFile,
	git,
	isAncestor,
	it,
	NEW_PIN,
	OLD_PIN,
	pushBranch,
	registerSyncConsumersFixture,
	runSync,
	stageConcurrentCommit,
	workDir,
} from "./helpers/sync-consumers-harness.js";

registerSyncConsumersFixture();

describe("sync_consumers.sh pin-bump branch handling", { tags: ["OsSpecific"] }, () => {
	it("appends a pin commit without force when the branch holds fixes, and leaves the PR alone", () => {
		git(workDir, "checkout", "-q", "-b", BRANCH);
		commitFile(
			".aislop/fork-commit",
			`${"c".repeat(40)}\n`,
			"chore: bump aislop fork pin to cccccccccccc",
		);
		commitFile("src/fix.txt", "fix for the new pin\n", "fix: make the new pin pass the gate");
		pushBranch();
		const fixTip = bareGit("rev-parse", BRANCH);

		const result = runSync();

		expect(result.status).toBe(0);
		expect(result.output).toContain("path=append");
		expect(isAncestor(fixTip, BRANCH)).toBe(true);
		expect(bareGit("rev-parse", `${BRANCH}^`)).toBe(fixTip);
		expect(bareGit("show", `${BRANCH}:.aislop/fork-commit`)).toBe(NEW_PIN);
		expect(bareGit("show", `${BRANCH}:src/fix.txt`)).toBe("fix for the new pin");
		expect(bareGit("log", "-1", "--format=%s", BRANCH)).toBe(
			"chore: bump aislop fork pin to bbbbbbbbbbbb",
		);
		expect(result.requests).not.toContain("PATCH");
	});

	it("treats a commit touching both pin files and a third file as a fix (issue 330)", () => {
		git(workDir, "checkout", "-q", "-b", BRANCH);
		fs.mkdirSync(path.join(workDir, ".aislop"), { recursive: true });
		fs.writeFileSync(path.join(workDir, ".aislop", "fork-commit"), `${"c".repeat(40)}\n`);
		fs.writeFileSync(path.join(workDir, ".aislop", "fork-archive-digests"), "stale digests\n");
		commitFile("src/fix.txt", "mixed\n", "fix: pin plus a source change");
		pushBranch();
		const mixedTip = bareGit("rev-parse", BRANCH);

		const result = runSync();

		expect(result.status).toBe(0);
		expect(result.output).toContain("path=append");
		expect(bareGit("rev-parse", `${BRANCH}^`)).toBe(mixedTip);
		expect(result.requests).not.toContain("PATCH");
	});

	it("rebuilds a branch touching only the two pin files (issue 330)", () => {
		git(workDir, "checkout", "-q", "-b", BRANCH);
		fs.writeFileSync(path.join(workDir, ".aislop", "fork-commit"), `${"c".repeat(40)}\n`);
		commitFile(".aislop/fork-archive-digests", "stale digests\n", "chore: previous bump");
		pushBranch();

		const result = runSync();

		expect(result.status).toBe(0);
		expect(result.output).toContain("path=rebuild");
		expect(bareGit("rev-parse", `${BRANCH}^`)).toBe(bareGit("rev-parse", "main"));
	});

	it.each([
		{
			id: "default-diverged-before-sync",
			advanceDuringUnshallow: false,
			expectedPath: "path=append",
			expectPatch: false,
		},
		{
			id: "default-fast-forwarded-during-unshallow-issue-129",
			advanceDuringUnshallow: true,
			expectedPath: "path=rebuild",
			expectPatch: true,
		},
	])(
		"appends when the branch has fallen behind a default branch that moved on ($id)",
		({ advanceDuringUnshallow, expectedPath, expectPatch }) => {
			git(workDir, "checkout", "-q", "-b", BRANCH);
			commitFile("src/fix.txt", "fix\n", "fix: consumer fix");
			pushBranch();
			const fixTip = bareGit("rev-parse", BRANCH);
			if (!advanceDuringUnshallow) {
				git(workDir, "checkout", "-q", "main");
				commitFile("README.md", "later work\n", "docs: later work on main");
				git(workDir, "push", "-q", "origin", "main");
			}

			const result = runSync(
				advanceDuringUnshallow ? { beforeUnshallow: { ref: "refs/heads/main", sha: fixTip } } : {},
			);

			expect(result.status).toBe(0);
			expect(result.output).toContain(expectedPath);
			expect(isAncestor(fixTip, BRANCH)).toBe(true);
			expect(bareGit("show", `${BRANCH}:src/fix.txt`)).toBe("fix");
			expect(bareGit("show", `${BRANCH}:.aislop/fork-commit`)).toBe(NEW_PIN);
			expect(result.requests.includes("PATCH")).toBe(expectPatch);
		},
	);

	it("records a rejected push as a failure and never retries with force", () => {
		git(workDir, "checkout", "-q", "-b", BRANCH);
		commitFile("src/fix.txt", "fix\n", "fix: consumer fix");
		pushBranch();
		const concurrentFixTip = stageConcurrentCommit(
			"src/second-fix.txt",
			"concurrent fix\n",
			"fix: concurrent fix on branch",
		);

		const result = runSync({
			beforePush: { ref: `refs/heads/${BRANCH}`, sha: concurrentFixTip },
		});

		expect(result.status).toBe(1);
		expect(result.output).toContain("not retried with force");
		expect(bareGit("rev-parse", BRANCH)).toBe(concurrentFixTip);
		expect(bareGit("show", `${BRANCH}:src/second-fix.txt`)).toBe("concurrent fix");
		expect(result.requests).not.toContain("PATCH");
	});

	it.each([
		{
			id: "pin-only-tip-unchanged",
			concurrentFixBeforePush: false,
			expectedStatus: 0,
			expectedOutput: "path=rebuild: PR already open",
			expectStaleAncestor: false,
			expectedPin: NEW_PIN,
			expectedSubject: "chore: bump aislop fork pin to bbbbbbbbbbbb",
			expectPatch: true,
		},
		{
			id: "concurrent-fix-appended-before-push-issue-129",
			concurrentFixBeforePush: true,
			expectedStatus: 1,
			expectedOutput: "path=rebuild: force-push to chore/aislop-pin-bump failed",
			expectStaleAncestor: true,
			expectedPin: "c".repeat(40),
			expectedSubject: "fix: concurrent fix",
			expectPatch: false,
		},
	])(
		"rebuilds and force-pushes when the branch holds only pin-bump commits ($id)",
		({
			concurrentFixBeforePush,
			expectedStatus,
			expectedOutput,
			expectStaleAncestor,
			expectedPin,
			expectedSubject,
			expectPatch,
		}) => {
			git(workDir, "checkout", "-q", "-b", BRANCH);
			commitFile(
				".aislop/fork-commit",
				`${"c".repeat(40)}\n`,
				"chore: bump aislop fork pin to cccccccccccc",
			);
			pushBranch();
			const staleTip = bareGit("rev-parse", BRANCH);
			const beforePush = concurrentFixBeforePush
				? {
						ref: `refs/heads/${BRANCH}`,
						sha: stageConcurrentCommit("src/fix.txt", "concurrent fix\n", "fix: concurrent fix"),
					}
				: undefined;

			const result = runSync({ beforePush });

			expect(result.status).toBe(expectedStatus);
			expect(result.output).toContain(expectedOutput);
			expect(isAncestor(staleTip, BRANCH)).toBe(expectStaleAncestor);
			expect(bareGit("show", `${BRANCH}:.aislop/fork-commit`)).toBe(expectedPin);
			expect(bareGit("log", "-1", "--format=%s", BRANCH)).toBe(expectedSubject);
			expect(result.requests.includes("PATCH")).toBe(expectPatch);
		},
	);

	it.each([
		{
			id: "branch-remains-absent",
			createBranchBeforePush: false,
			expectedStatus: 0,
			expectedOutput: "path=rebuild: PR opened",
			expectedPin: NEW_PIN,
			expectedSubject: "chore: bump aislop fork pin to bbbbbbbbbbbb",
		},
		{
			id: "concurrent-branch-created-before-push-issue-129",
			createBranchBeforePush: true,
			expectedStatus: 1,
			expectedOutput: "path=rebuild: force-push to chore/aislop-pin-bump failed",
			expectedPin: OLD_PIN,
			expectedSubject: "fix: concurrent fix",
		},
	])(
		"rebuilds from the default branch when no pin-bump branch exists ($id)",
		({ createBranchBeforePush, expectedStatus, expectedOutput, expectedPin, expectedSubject }) => {
			git(workDir, "checkout", "-q", "-b", BRANCH);
			const beforePush = createBranchBeforePush
				? {
						ref: `refs/heads/${BRANCH}`,
						sha: stageConcurrentCommit("src/fix.txt", "concurrent fix\n", "fix: concurrent fix"),
					}
				: undefined;

			const result = runSync({ prCreateStatus: 201, beforePush });

			expect(result.status).toBe(expectedStatus);
			expect(result.output).toContain(expectedOutput);
			expect(bareGit("rev-parse", `${BRANCH}^`)).toBe(bareGit("rev-parse", "main"));
			expect(bareGit("show", `${BRANCH}:.aislop/fork-commit`)).toBe(expectedPin);
			expect(bareGit("log", "-1", "--format=%s", BRANCH)).toBe(expectedSubject);
			expect(result.requests).not.toContain("PATCH");
		},
	);
});
