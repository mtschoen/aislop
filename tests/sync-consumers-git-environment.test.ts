import fs from "node:fs";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { describe, expect, vi } from "vitest";
import {
	BRANCH,
	bareGit,
	commitFile,
	controlledGitEnvironment,
	git,
	hasBranch,
	isAncestor,
	it,
	itWithoutRepositories,
	NEW_PIN,
	pushBranch,
	registerSyncConsumersFixture,
	root,
	runSync,
	trapDir,
	workDir,
} from "./helpers/sync-consumers-harness.js";

registerSyncConsumersFixture();

describe("sync_consumers.sh inherited Git configuration (issue 180)", {
	tags: ["OsSpecific"],
}, () => {
	itWithoutRepositories("filters override names regardless of casing", () => {
		vi.stubEnv("git_config_parameters", "inherited");
		vi.stubEnv("Git_Dir", "inherited");

		const environment = controlledGitEnvironment();

		expect(environment).not.toHaveProperty("git_config_parameters");
		expect(environment).not.toHaveProperty("Git_Dir");
	});

	describe("counted configuration", () => {
		it.override("inheritedGitOverrides", {
			forRoot: (temporaryRoot) => ({
				GIT_CONFIG_COUNT: "3",
				GIT_CONFIG_KEY_0: "remote.origin.pushurl",
				GIT_CONFIG_VALUE_0: pathToFileURL(path.join(temporaryRoot, "trap-remote", "consumer.git"))
					.href,
				GIT_CONFIG_KEY_1: "user.name",
				GIT_CONFIG_VALUE_1: "inherited-user",
				GIT_CONFIG_KEY_2: "user.email",
				GIT_CONFIG_VALUE_2: "inherited@example.invalid",
			}),
		});

		it("keeps fixture seeding and helper pushes in the intended bare repository", () => {
			expect(hasBranch("main")).toBe(true);
			commitFile("src/fix.txt", "fix\n", "fix: consumer fix");
			pushBranch();

			expect(isAncestor(git(workDir, "rev-parse", "HEAD"), BRANCH)).toBe(true);
			expect(git(trapDir, "for-each-ref", "--format=%(refname)")).toBe("");
		});
	});

	describe("legacy configuration parameters", () => {
		it.override("inheritedGitOverrides", {
			forRoot: (temporaryRoot) => ({
				GIT_CONFIG_PARAMETERS: `'url.${pathToFileURL(path.join(temporaryRoot, "trap-remote", "consumer.git")).href}.insteadOf=http://claude-code:test-token@gitea.test/schoen/consumer.git'`,
			}),
		});

		it("preserves the script's fixture-owned URL mapping", () => {
			const result = runSync({ prCreateStatus: 201 });

			expect(result.status).toBe(0);
			expect(bareGit("show", `${BRANCH}:.aislop/fork-commit`)).toBe(NEW_PIN);
			expect(git(trapDir, "for-each-ref", "--format=%(refname)")).toBe("");
		});
	});

	describe("repository selection", () => {
		it.override("inheritedGitOverrides", {
			forRoot: (temporaryRoot) => ({
				GIT_DIR: path.join(temporaryRoot, "trap-remote", "consumer.git"),
				GIT_WORK_TREE: path.join(temporaryRoot, "work"),
				GIT_INDEX_FILE: path.join(temporaryRoot, "injected-index"),
			}),
		});

		it("uses the requested fixture repositories and index", () => {
			expect(hasBranch("main")).toBe(true);
			expect(fs.existsSync(path.join(root, "injected-index"))).toBe(false);
			commitFile("src/fix.txt", "fix\n", "fix: consumer fix");
			pushBranch();

			expect(hasBranch(BRANCH)).toBe(true);
			expect(git(trapDir, "for-each-ref", "--format=%(refname)")).toBe("");
		});
	});
});

describe("sync_consumers.sh bot commit identity", { tags: ["OsSpecific"] }, () => {
	it.override("inheritedGitOverrides", {
		forRoot: () => ({
			GIT_AUTHOR_NAME: "inherited-author",
			GIT_AUTHOR_EMAIL: "inherited-author@example.invalid",
			GIT_COMMITTER_NAME: "inherited-committer",
			GIT_COMMITTER_EMAIL: "inherited-committer@example.invalid",
		}),
	});

	it("authors fixture and bump commits with their controlled identities (issue 180)", () => {
		const result = runSync({ prCreateStatus: 201 });

		expect(result.status).toBe(0);
		expect(result.requests).toContain("GET http://gitea.test/api/v1/user");
		expect(bareGit("log", "-1", "--format=%an <%ae>", "main")).toBe(
			"tester <tester@example.invalid>",
		);
		expect(bareGit("log", "-1", "--format=%cn <%ce>", "main")).toBe(
			"tester <tester@example.invalid>",
		);
		expect(bareGit("log", "-1", "--format=%an <%ae>", BRANCH)).toBe(
			"claude-code <claude-code@llamabox.internal>",
		);
		expect(bareGit("log", "-1", "--format=%cn <%ce>", BRANCH)).toBe(
			"claude-code <claude-code@llamabox.internal>",
		);
	});

	it.each([
		{ id: "request-fails", userStatus: 401, userJson: '{"message":"unauthorized"}' },
		{ id: "email-missing", userStatus: 200, userJson: '{"login":"claude-code","email":""}' },
	])(
		"fails the run before any bump when the identity cannot be read ($id)",
		({ userStatus, userJson }) => {
			const result = runSync({ prCreateStatus: 201, userStatus, userJson });

			expect(result.status).toBe(1);
			expect(result.output).toContain("refusing to author bump commits");
			expect(result.requests).not.toContain("POST");
			expect(hasBranch(BRANCH)).toBe(false);
		},
	);
});
