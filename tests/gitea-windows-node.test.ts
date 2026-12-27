import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { parse as parseYaml } from "yaml";
import { isSupportedNodeVersion, verifyNodeVersion } from "../ci/verify-node-version.mjs";
import { removeFixtureDirectory } from "./helpers/remove-fixture-directory.js";

interface WorkflowStep {
	name?: string;
	shell?: string;
	run?: string;
	if?: string;
	env?: Record<string, string>;
	"continue-on-error"?: boolean;
}

interface WorkflowJob {
	if?: string;
	needs?: string[];
	"timeout-minutes"?: number;
	steps: WorkflowStep[];
}

const packageManifest = JSON.parse(fs.readFileSync("package.json", "utf8")) as {
	engines: { node: string };
};
const ciWorkflow = parseYaml(fs.readFileSync(".gitea/workflows/ci.yml", "utf8")) as {
	jobs: Record<string, WorkflowJob>;
};
const nightlyWorkflow = parseYaml(fs.readFileSync(".gitea/workflows/nightly.yml", "utf8")) as {
	jobs: Record<string, WorkflowJob>;
};

const checkJob = ciWorkflow.jobs.check;
const checkStep = checkJob.steps.find(
	(step) => step.name === "Require core and active satellites to pass",
);
if (!checkStep?.run) {
	throw new Error("Aggregate Build & test gate step is missing");
}

describe("Gitea host Node supported-range guard and Build & test gate", () => {
	it("verifies host Node unconditionally before pnpm, installation, and build on all host-Node jobs", () => {
		const hostNodeJobs: Array<[string, WorkflowJob]> = [
			["ci:test-core", ciWorkflow.jobs["test-core"]],
			["ci:test-linux", ciWorkflow.jobs["test-linux"]],
			["ci:test-windows", ciWorkflow.jobs["test-windows"]],
			["nightly:nightly-windows", nightlyWorkflow.jobs["nightly-windows"]],
			["nightly:nightly-macos", nightlyWorkflow.jobs["nightly-macos"]],
		];

		for (const [label, job] of hostNodeJobs) {
			const guardIndex = job.steps.findIndex((step) =>
				step.run?.includes("node ci/verify-node-version.mjs"),
			);
			expect(guardIndex, label).toBeGreaterThanOrEqual(0);
			const guardStep = job.steps[guardIndex];
			expect(guardStep.if, label).toBeUndefined();
			expect(guardStep["continue-on-error"], label).toBeUndefined();

			const laterStepIndexes = job.steps.flatMap((step, index) =>
				step.name === "Ensure pnpm matches packageManager" ||
				step.name === "Install dependencies" ||
				step.name === "Build"
					? [index]
					: [],
			);
			expect(laterStepIndexes, label).toHaveLength(3);
			for (const index of laterStepIndexes) {
				expect(guardIndex, label).toBeLessThan(index);
			}
		}
	});

	it("keeps the bounded predicate coupled to the manifest engine policy", () => {
		// Changing this policy requires deliberately updating ci/verify-node-version.mjs.
		expect(packageManifest.engines.node).toBe("^22.18.0 || >=24.11.0");
	});

	it("documents the same runtime floor in the installation guide", () => {
		const installation = fs.readFileSync("docs/installation.md", "utf8");
		expect(installation).toContain(`**Node.js** ${packageManifest.engines.node}`);
		expect(installation).not.toContain("**Node.js** >= 20");
	});

	it.each([
		{ version: "18.20.0", supported: false },
		{ version: "20.19.0", supported: false },
		{ version: "21.7.0", supported: false },
		{ version: "22.17.0", supported: false },
		{ version: "22.17.99", supported: false },
		{ version: "23.0.0", supported: false },
		{ version: "24.0.0", supported: false },
		{ version: "24.10.0", supported: false },
		{ version: "24.10.99", supported: false },
		{ version: "22.18.0-rc.1", supported: false },
		{ version: "24.11.0-rc.1", supported: false },
		{ version: "25.0.0-rc.1", supported: false },
		{ version: "22.18.0", supported: true },
		{ version: "22.18.1", supported: true },
		{ version: "22.23.3", supported: true },
		{ version: "24.11.0", supported: true },
		{ version: "24.11.1", supported: true },
		{ version: "25.0.0", supported: true },
		{ version: "24.11.0+build.1", supported: true },
	])("enforces engines.node boundaries (issue 181): $version", ({ version, supported }) => {
		expect(isSupportedNodeVersion(`v${version}`)).toBe(supported);
		const result = verifyNodeVersion(`v${version}`, packageManifest.engines.node);
		expect(result.supported).toBe(supported);
		if (supported) {
			expect(result.version).toBe(`v${version}`);
		} else {
			expect(result.message).toContain(`v${version}`);
			expect(result.message).toContain(packageManifest.engines.node);
			expect(result.message).not.toContain("< 20");
		}
	});

	it.each(["", "not-a-version", "v22.18", "v022.18.0"])(
		"rejects malformed version string: %j",
		(version) => {
			expect(isSupportedNodeVersion(version)).toBe(false);
			const result = verifyNodeVersion(version, packageManifest.engines.node);
			expect(result.supported).toBe(false);
			expect(result.message).toContain(packageManifest.engines.node);
		},
	);

	it("runs ci/verify-node-version.mjs as a CLI entrypoint", () => {
		const supportedRun = spawnSync(process.execPath, ["ci/verify-node-version.mjs"], {
			encoding: "utf8",
		});
		expect(supportedRun.error).toBeUndefined();
		expect(supportedRun.status, supportedRun.stderr).toBe(0);
		expect(supportedRun.stdout.trim()).toBe(process.version);

		const rejectedRun = spawnSync(process.execPath, ["ci/verify-node-version.mjs", "v20.19.0"], {
			encoding: "utf8",
		});
		expect(rejectedRun.error).toBeUndefined();
		expect(rejectedRun.status).toBe(1);
		expect(rejectedRun.stderr).toContain("v20.19.0");
		expect(rejectedRun.stderr).toContain(packageManifest.engines.node);
	});

	it.skipIf(process.platform === "win32")(
		"wires LINUX_CI and WINDOWS_CI and enforces the aggregate Build & test gate policy",
		{ tags: ["OsSpecific"] },
		async () => {
			expect(ciWorkflow.jobs["test-linux"].if).toBe("vars.LINUX_CI != 'off'");
			expect(ciWorkflow.jobs["test-windows"].if).toBe("vars.WINDOWS_CI != 'off'");
			expect(checkJob.needs).toEqual(["test-core", "test-linux", "test-windows"]);
			expect(checkJob.if).toBe("${{ always() }}");
			expect(checkStep.env).toEqual({
				LINUX_CI: "${{ vars.LINUX_CI }}",
				WINDOWS_CI: "${{ vars.WINDOWS_CI }}",
			});

			const directory = fs.mkdtempSync(path.join(os.tmpdir(), "aislop-build-test-gate-"));
			try {
				const cases = [
					{
						id: "normal-success",
						linuxCi: "",
						windowsCi: "",
						core: "success",
						linux: "success",
						windows: "success",
						expectedStatus: 0,
						expectedLog: "Build & test gate satisfied.",
					},
					{
						id: "windows-configured-skip",
						linuxCi: "",
						windowsCi: "off",
						core: "success",
						linux: "success",
						windows: "skipped",
						expectedStatus: 0,
						expectedLog: "Build & test gate satisfied.",
					},
					{
						id: "linux-configured-skip",
						linuxCi: "off",
						windowsCi: "",
						core: "success",
						linux: "skipped",
						windows: "success",
						expectedStatus: 0,
						expectedLog: "Build & test gate satisfied.",
					},
					{
						id: "both-satellites-configured-skip",
						linuxCi: "off",
						windowsCi: "off",
						core: "success",
						linux: "skipped",
						windows: "skipped",
						expectedStatus: 0,
						expectedLog: "Build & test gate satisfied.",
					},
					{
						id: "windows-unconfigured-skip-unset",
						linuxCi: "",
						windowsCi: "",
						core: "success",
						linux: "success",
						windows: "skipped",
						expectedStatus: 1,
						expectedLog: "",
					},
					{
						id: "windows-unconfigured-skip-on",
						linuxCi: "",
						windowsCi: "on",
						core: "success",
						linux: "success",
						windows: "skipped",
						expectedStatus: 1,
						expectedLog: "",
					},
					{
						id: "linux-unconfigured-skip-unset",
						linuxCi: "",
						windowsCi: "",
						core: "success",
						linux: "skipped",
						windows: "success",
						expectedStatus: 1,
						expectedLog: "",
					},
					{
						id: "linux-unconfigured-skip-on",
						linuxCi: "on",
						windowsCi: "",
						core: "success",
						linux: "skipped",
						windows: "success",
						expectedStatus: 1,
						expectedLog: "",
					},
					{
						id: "core-failure-with-both-off",
						linuxCi: "off",
						windowsCi: "off",
						core: "failure",
						linux: "skipped",
						windows: "skipped",
						expectedStatus: 1,
						expectedLog: "",
					},
					{
						id: "core-skipped-with-both-off",
						linuxCi: "off",
						windowsCi: "off",
						core: "skipped",
						linux: "skipped",
						windows: "skipped",
						expectedStatus: 1,
						expectedLog: "",
					},
					{
						id: "linux-failure-with-off",
						linuxCi: "off",
						windowsCi: "",
						core: "success",
						linux: "failure",
						windows: "success",
						expectedStatus: 1,
						expectedLog: "",
					},
					{
						id: "linux-cancelled-with-off",
						linuxCi: "off",
						windowsCi: "",
						core: "success",
						linux: "cancelled",
						windows: "success",
						expectedStatus: 1,
						expectedLog: "",
					},
					{
						id: "windows-failure-with-off",
						linuxCi: "",
						windowsCi: "off",
						core: "success",
						linux: "success",
						windows: "failure",
						expectedStatus: 1,
						expectedLog: "",
					},
					{
						id: "windows-cancelled-with-off",
						linuxCi: "",
						windowsCi: "off",
						core: "success",
						linux: "success",
						windows: "cancelled",
						expectedStatus: 1,
						expectedLog: "",
					},
				];
				const stepBody = (checkStep.run ?? "")
					.replaceAll("${{ needs.test-core.result }}", "$CORE_RESULT")
					.replaceAll("${{ needs.test-linux.result }}", "$LINUX_RESULT")
					.replaceAll("${{ needs.test-windows.result }}", "$WINDOWS_RESULT");
				const harness = [
					"run_gate() {",
					'  LINUX_CI="$1" WINDOWS_CI="$2" CORE_RESULT="$3" LINUX_RESULT="$4" WINDOWS_RESULT="$5" /bin/bash --noprofile --norc -e -c "$GATE_SCRIPT"',
					"}",
					...cases.map(
						(entry) =>
							`out="$(run_gate '${entry.linuxCi}' '${entry.windowsCi}' '${entry.core}' '${entry.linux}' '${entry.windows}' 2>&1)" && status=0 || status=$?; printf '===CASE:${entry.id}:%s===\\n%s\\n===END===\\n' "$status" "$out"`,
					),
				].join("\n");

				const result = spawnSync("/bin/bash", ["--noprofile", "--norc", "-c", harness], {
					cwd: directory,
					encoding: "utf8",
					env: {
						PATH: "/usr/bin:/bin",
						HOME: directory,
						TMPDIR: directory,
						XDG_CONFIG_HOME: path.join(directory, "config"),
						XDG_CACHE_HOME: path.join(directory, "cache"),
						GATE_SCRIPT: stepBody,
					},
				});

				expect(result.error).toBeUndefined();
				expect(result.status, result.stdout + result.stderr).toBe(0);
				for (const entry of cases) {
					const pattern = new RegExp(`===CASE:${entry.id}:(\\d+)===\\n([\\s\\S]*?)\\n===END===`);
					const match = pattern.exec(result.stdout);
					expect(match, `missing case output for ${entry.id}`).not.toBeNull();
					const [, statusText, output] = match as RegExpExecArray;
					expect(Number(statusText), `${entry.id}:\n${output}`).toBe(entry.expectedStatus);
					expect(output, entry.id).toContain(`test-core: ${entry.core}`);
					expect(output, entry.id).toContain(`test-linux: ${entry.linux}`);
					expect(output, entry.id).toContain(`test-windows: ${entry.windows}`);
					if (entry.expectedLog) {
						expect(output, entry.id).toContain(entry.expectedLog);
					} else {
						expect(output, entry.id).not.toContain("Build & test gate satisfied.");
					}
				}
			} finally {
				await removeFixtureDirectory(directory);
			}
		},
	);
});
