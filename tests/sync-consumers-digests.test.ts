import { describe, expect } from "vitest";
import {
	ARCHIVE_DIGESTS,
	ARCHIVE_FILES,
	BRANCH,
	bareGit,
	commitFile,
	git,
	hasBranch,
	it,
	itWithoutRepositories,
	NEW_PIN,
	registerSyncConsumersFixture,
	runSync,
	workDir,
} from "./helpers/sync-consumers-harness.js";

registerSyncConsumersFixture();

describe("consumer archive digests (issue 330)", { tags: ["OsSpecific"] }, () => {
	it("commits the pin and exact digests of three anonymous downloads together", () => {
		const result = runSync({ prCreateStatus: 201 });

		expect(result.status).toBe(0);
		expect(bareGit("log", "-1", "--format=", "--name-only", BRANCH)).toBe(
			".aislop/fork-archive-digests\n.aislop/fork-commit",
		);
		expect(bareGit("rev-list", "--count", `main..${BRANCH}`)).toBe("1");
		expect(bareGit("show", `${BRANCH}:.aislop/fork-commit`)).toBe(NEW_PIN);
		const digests = bareGit("cat-file", "blob", `${BRANCH}:.aislop/fork-archive-digests`);
		expect(bareGit("cat-file", "-s", `${BRANCH}:.aislop/fork-archive-digests`)).toBe(
			String(ARCHIVE_DIGESTS.length),
		);
		expect(digests).toBe(ARCHIVE_DIGESTS.trimEnd());
		expect(result.requests.split("\n").filter((line) => line.startsWith("archive "))).toEqual(
			ARCHIVE_FILES.map((file) => `archive ${file} authorization=no`),
		);
		expect(result.requests).toContain(".aislop/fork-archive-digests");
	});

	itWithoutRepositories.each([
		...ARCHIVE_FILES.map((file) => ({ file, mode: "404" as const, error: "HTTP 404" })),
		{ file: ARCHIVE_FILES[1], mode: "transport" as const, error: "transport" },
		{ file: ARCHIVE_FILES[2], mode: "empty" as const, error: "empty" },
	])("stops before listing consumers on $mode for $file", ({ file, mode, error }) => {
		const result = runSync({ archiveFailure: { file, mode } });

		expect(result.status).toBe(1);
		const diagnostic = result.output.split("\n").find((line) => line.includes(file)) ?? "";
		expect(diagnostic).toContain(NEW_PIN);
		expect(diagnostic).toContain(error);
		expect(result.requests).not.toMatch(/\/api\/v1\/repos\/|POST /);
	});

	it.each([undefined, "stale\n"])(
		"updates an already-pinned consumer with digests %j",
		(digests) => {
			commitFile(".aislop/fork-commit", `${NEW_PIN}\n`, "chore: pin new SHA");
			if (digests) commitFile(".aislop/fork-archive-digests", digests, "chore: seed stale digests");
			git(workDir, "push", "-q", "origin", "main");

			const result = runSync({ currentPin: NEW_PIN, currentDigests: digests, prCreateStatus: 201 });

			expect(result.status).toBe(0);
			expect(result.output).toContain("PR opened");
			expect(bareGit("show", `${BRANCH}:.aislop/fork-archive-digests`)).toBe(
				ARCHIVE_DIGESTS.trimEnd(),
			);
		},
	);

	it("skips an already-pinned consumer only after checking its matching digests", () => {
		const result = runSync({ currentPin: NEW_PIN, currentDigests: ARCHIVE_DIGESTS });

		expect(result.status).toBe(0);
		expect(result.requests).toContain(
			"GET http://gitea.test/api/v1/repos/schoen/consumer/contents/.aislop/fork-archive-digests?ref=main",
		);
		expect(result.output).toContain("already pinned");
		expect(result.requests).not.toContain("POST ");
		expect(hasBranch(BRANCH)).toBe(false);
	});

	it("refuses a directory at the digest path rather than committing a nested file", () => {
		commitFile(".aislop/fork-archive-digests/README", "not a manifest\n", "chore: seed directory");
		git(workDir, "push", "-q", "origin", "main");

		const result = runSync();

		expect(result.status).toBe(1);
		expect(result.output).toContain("local commit failed");
		expect(hasBranch(BRANCH)).toBe(false);
	});
});
