import fs from "node:fs";
import { describe, expect, it } from "vitest";
import { parse as parseYaml } from "yaml";
import config from "../vitest.config.js";

const workflow = parseYaml(fs.readFileSync(".gitea/workflows/ci.yml", "utf8")) as {
	env: Record<string, string>;
};

describe("vitest config", () => {
	const ciTestTimeout = Number(workflow.env.VITEST_TEST_TIMEOUT_MS);

	it("gives local runs the per-test limit CI passes", () => {
		expect(config.test?.testTimeout).toBe(ciTestTimeout);
	});

	it("never gives hooks a tighter limit than the per-test limit CI passes", () => {
		expect(Number.isFinite(ciTestTimeout)).toBe(true);
		expect(config.test?.hookTimeout).toBeGreaterThanOrEqual(ciTestTimeout);
	});
});
