import fs from "node:fs";
import { describe, expect, it } from "vitest";
import { parse as parseYaml } from "yaml";
import config from "../vitest.config.js";
import { isolateJbCacheEnv } from "./helpers/isolate-jb-cache-env.js";

const workflow = parseYaml(fs.readFileSync(".gitea/workflows/ci.yml", "utf8")) as {
	env: Record<string, string>;
};
const nightlyWorkflow = parseYaml(fs.readFileSync(".gitea/workflows/nightly.yml", "utf8")) as {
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

	it("declares the OsSpecific tag and matches nightly timeout", () => {
		expect(config.test?.tags).toContainEqual(expect.objectContaining({ name: "OsSpecific" }));
		expect(Number(nightlyWorkflow.env.VITEST_TEST_TIMEOUT_MS)).toBe(ciTestTimeout);
	});

	it("isolates ambient InspectCode cache variables in Vitest setup", () => {
		expect(config.test?.setupFiles).toContain("tests/helpers/isolate-jb-cache-env.ts");
		expect(process.env.AISLOP_JB_CACHES_HOME).toBeUndefined();
		expect(process.env.AISLOP_JB_CACHE_EPOCH).toBeUndefined();

		const environment: NodeJS.ProcessEnv = {
			AISLOP_JB_CACHES_HOME: "/tmp/ambient-cache",
			AISLOP_JB_CACHE_EPOCH: "ambient-epoch",
			KEEP_ME: "value",
		};
		isolateJbCacheEnv(environment);
		expect(environment).toEqual({ KEEP_ME: "value" });
	});
});
