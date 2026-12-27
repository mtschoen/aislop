import path from "node:path";
import { describe, expect } from "vitest";
import {
	BRANCH,
	bareDir,
	git,
	it,
	NEW_PIN,
	registerSyncConsumersFixture,
	root,
	runSync,
} from "./helpers/sync-consumers-harness.js";

registerSyncConsumersFixture();

describe("sync_consumers.sh auto-bump label and guarded auto-merge warnings", {
	tags: ["OsSpecific"],
}, () => {
	const warningFailureCases = (
		[
			{ operation: "label-lookup", labelExists: true },
			{ operation: "label-create", labelExists: false },
			{ operation: "label-apply", labelExists: true },
			{ operation: "merge", labelExists: true },
		] as const
	).flatMap(({ operation, labelExists }) =>
		(["http", "transport"] as const).map((mode) => ({ operation, labelExists, mode })),
	);

	it.each(warningFailureCases)(
		"records a warning and processes the second consumer after $operation $mode failure",
		({ operation, labelExists, mode }) => {
			const secondBare = path.join(root, "remote", "consumer-two.git");
			git(root, "clone", "-q", "--bare", bareDir, secondBare);

			const result = runSync({
				prCreateStatus: 201,
				labelExists,
				twoConsumers: true,
				failure: { operation, mode },
			});

			expect(result.status).toBe(0);
			const warningRow =
				result.output.split("\n").find((line) => /^consumer\s+warning\s+/.test(line)) ?? "";
			const expectedDetail =
				operation === "merge"
					? `warning: auto-merge request returned ${mode === "http" ? "500" : "curl-error"}`
					: "warning: could not apply label auto-bump to PR #7";
			expect(warningRow).toContain(expectedDetail);
			expect(result.output).toMatch(/^consumer-two\s+auto-bump\s+/m);
			expect(git(secondBare, "show", `${BRANCH}:.aislop/fork-commit`)).toBe(NEW_PIN);
		},
	);
});
