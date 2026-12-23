import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { parse as parseYaml } from "yaml";
import { removeFixtureDirectory } from "./helpers/remove-fixture-directory.js";

interface WorkflowStep {
	name?: string;
	shell?: string;
	run: string;
	if?: string;
	env?: Record<string, string>;
	"continue-on-error"?: boolean;
}

const packageManifest = JSON.parse(fs.readFileSync("package.json", "utf8")) as {
	engines: { node: string };
};
const workflow = parseYaml(fs.readFileSync(".gitea/workflows/ci.yml", "utf8")) as {
	jobs: {
		"test-ubuntu": { steps: WorkflowStep[] };
		"test-windows": { if?: string; "timeout-minutes": number; steps: WorkflowStep[] };
		check: { if?: string; needs?: string[]; steps: WorkflowStep[] };
	};
};
const ubuntuSteps = workflow.jobs["test-ubuntu"].steps;
const windowsJob = workflow.jobs["test-windows"];
const windowsSteps = windowsJob.steps;
const guardStep = windowsSteps.find((step) => step.name?.startsWith("Verify host Node"));
if (!guardStep) throw new Error("Windows host Node verification step is missing");
const windowsTestStep = windowsSteps.find((step) => step.name === "Test");
if (!windowsTestStep) throw new Error("Windows Test step is missing");
const checkJob = workflow.jobs.check;
const checkStep = checkJob.steps.find((step) => step.name === "Require both legs to pass");
if (!checkStep) throw new Error("Aggregate Build & test gate step is missing");

const powershellExecutable = process.env.PWSH_PATH ?? "pwsh";
const powershellProbe = spawnSync(powershellExecutable, [
	"-NoProfile",
	"-NonInteractive",
	"-Command",
	"exit 0",
]);
const skipPowerShell = powershellProbe.status !== 0 && process.platform !== "win32";
const powerShellIt = it.skipIf(skipPowerShell);
if (skipPowerShell) {
	console.info(
		"pwsh is unavailable; skipping executable Windows guard cases on this non-Windows host.",
	);
}

const runGuard = async (versionOutput: string, versionExitCode = 0) => {
	const directory = fs.mkdtempSync(path.join(os.tmpdir(), "aislop-windows-node-"));
	try {
		const binaryDirectory = path.join(directory, "bin");
		fs.mkdirSync(binaryDirectory);
		fs.copyFileSync("package.json", path.join(directory, "package.json"));
		const major = /^\d+/.exec(versionOutput.replace(/^v/, ""))?.[0] ?? "22";
		const script = process.platform === "win32" ? "node.cmd" : "node";
		const contents =
			process.platform === "win32"
				? [
						"@echo off",
						'if "%~1"=="--version" (',
						"echo %FAKE_NODE_VERSION%",
						"exit /b %FAKE_NODE_EXIT%",
						")",
						'if "%~1"=="-e" (',
						"echo %FAKE_NODE_MAJOR%",
						"exit /b 0",
						")",
						"exit /b 64",
					]
				: [
						"#!/bin/sh",
						'if [ "$1" = "--version" ]; then',
						"printf '%s\\n' \"$FAKE_NODE_VERSION\"",
						'exit "$FAKE_NODE_EXIT"',
						"fi",
						'if [ "$1" = "-e" ]; then',
						"printf '%s\\n' \"$FAKE_NODE_MAJOR\"",
						"exit 0",
						"fi",
						"exit 64",
					];
		fs.writeFileSync(path.join(binaryDirectory, script), contents.join("\n"), { mode: 0o755 });
		return spawnSync(
			powershellExecutable,
			["-NoProfile", "-NonInteractive", "-Command", guardStep.run],
			{
				cwd: directory,
				encoding: "utf8",
				env: {
					...process.env,
					PATH: `${binaryDirectory}${path.delimiter}${process.env.PATH ?? ""}`,
					FAKE_NODE_VERSION: versionOutput,
					FAKE_NODE_EXIT: String(versionExitCode),
					FAKE_NODE_MAJOR: major,
				},
			},
		);
	} finally {
		await removeFixtureDirectory(directory);
	}
};

describe("Gitea Windows host Node supported-range guard", () => {
	it("reserves 45 minutes for the Windows test job", () => {
		expect(windowsJob["timeout-minutes"]).toBe(45);
	});

	it("runs unconditionally before Corepack, installation, and build steps", () => {
		const guardIndex = windowsSteps.indexOf(guardStep);
		const laterStepIndexes = windowsSteps.flatMap((step, index) =>
			step.name?.startsWith("Activate pnpm") ||
			step.name === "Install dependencies" ||
			step.name === "Build"
				? [index]
				: [],
		);

		expect(guardStep.name).toContain("supported range");
		expect(guardStep.shell).toBe("pwsh");
		expect(guardStep.if).toBeUndefined();
		expect(guardStep["continue-on-error"]).toBeUndefined();
		expect(laterStepIndexes).toHaveLength(3);
		for (const index of laterStepIndexes) expect(guardIndex).toBeLessThan(index);
	});

	it("skips sync-consumers on Windows PRs and cli-ergonomics on all PR test legs (issues 215, 222)", () => {
		expect(windowsTestStep.shell).toBe("pwsh");
		expect(windowsTestStep.run.trim()).toBe(
			"pnpm vitest run --testTimeout=${{ env.VITEST_TEST_TIMEOUT_MS }} ${{ github.event_name == 'pull_request' && '--exclude=tests/sync-consumers-*.test.ts --exclude=tests/cli-ergonomics.test.ts' || '' }} ${{ steps.timing_start.outcome == 'success' && '--reporter=default --reporter=github-actions --reporter=junit --outputFile=TestResults/junit-vitest.xml' || '' }}",
		);
		for (const step of ubuntuSteps) {
			if (step.name === "Test" || step.name === "Measure coverage") {
				expect(step.run).toContain(
					"${{ github.event_name == 'pull_request' && '--exclude=tests/cli-ergonomics.test.ts' || '' }}",
				);
				expect(step.run).not.toContain("sync-consumers");
			}
		}
	});

	it("keeps the bounded predicate coupled to the manifest engine policy", () => {
		// Changing this policy requires deliberately updating the two PowerShell intervals.
		expect(packageManifest.engines.node).toBe("^22.18.0 || >=24.11.0");
	});

	it("documents the same runtime floor in the installation guide", () => {
		const installation = fs.readFileSync("docs/installation.md", "utf8");
		expect(installation).toContain(`**Node.js** ${packageManifest.engines.node}`);
		expect(installation).not.toContain("**Node.js** >= 20");
	});

	powerShellIt.each([
		{ version: "18.20.0", expectedStatus: 1 },
		{ version: "20.19.0", expectedStatus: 1 },
		{ version: "21.7.0", expectedStatus: 1 },
		{ version: "22.17.0", expectedStatus: 1 },
		{ version: "22.17.99", expectedStatus: 1 },
		{ version: "23.0.0", expectedStatus: 1 },
		{ version: "24.0.0", expectedStatus: 1 },
		{ version: "24.10.0", expectedStatus: 1 },
		{ version: "24.10.99", expectedStatus: 1 },
		{ version: "22.18.0-rc.1", expectedStatus: 1 },
		{ version: "24.11.0-rc.1", expectedStatus: 1 },
		{ version: "25.0.0-rc.1", expectedStatus: 1 },
		{ version: "22.18.0", expectedStatus: 0 },
		{ version: "22.18.1", expectedStatus: 0 },
		{ version: "22.23.3", expectedStatus: 0 },
		{ version: "24.11.0", expectedStatus: 0 },
		{ version: "24.11.1", expectedStatus: 0 },
		{ version: "25.0.0", expectedStatus: 0 },
		{ version: "24.11.0+build.1", expectedStatus: 0 },
	])(
		"enforces engines.node boundaries (issue 181): $version",
		async ({ version, expectedStatus }) => {
			const result = await runGuard(`v${version}`);
			const output = result.stdout + result.stderr;

			expect(result.error).toBeUndefined();
			expect(result.status, output).toBe(expectedStatus);
			if (expectedStatus === 0) {
				expect(result.stdout).toContain(`v${version}`);
			} else {
				expect(output).toContain(`v${version}`);
				expect(output).toContain(packageManifest.engines.node);
				expect(output).not.toContain("< 20");
			}
		},
	);

	powerShellIt.each([
		{ name: "native version command failure", output: "v22.18.0", exitCode: 1 },
		{ name: "malformed version output", output: "not-a-version", exitCode: 0 },
	])("rejects a $name", async ({ output, exitCode }) => {
		const result = await runGuard(output, exitCode);

		expect(result.error).toBeUndefined();
		expect(result.status, result.stdout + result.stderr).not.toBe(0);
	});

	it.skipIf(process.platform === "win32")(
		"wires WINDOWS_CI and enforces the aggregate Build & test gate policy while preserving original leg results",
		async () => {
			expect(windowsJob.if).toBe("vars.WINDOWS_CI != 'off'");
			expect(checkJob.needs).toEqual(["test-ubuntu", "test-windows"]);
			expect(checkJob.if).toBe("${{ always() }}");
			expect(checkStep.env).toEqual({ WINDOWS_CI: "${{ vars.WINDOWS_CI }}" });

			const directory = fs.mkdtempSync(path.join(os.tmpdir(), "aislop-build-test-gate-"));
			try {
				const cases = [
					{
						id: "normal-success",
						windowsCi: "",
						ubuntu: "success",
						windows: "success",
						expectedStatus: 0,
						expectedLog: "Build & test gate satisfied.",
					},
					{
						id: "configured-skip",
						windowsCi: "off",
						ubuntu: "success",
						windows: "skipped",
						expectedStatus: 0,
						expectedLog: "Build & test gate satisfied.",
					},
					{
						id: "unconfigured-skip-unset",
						windowsCi: "",
						ubuntu: "success",
						windows: "skipped",
						expectedStatus: 1,
						expectedLog: "",
					},
					{
						id: "unconfigured-skip-on",
						windowsCi: "on",
						ubuntu: "success",
						windows: "skipped",
						expectedStatus: 1,
						expectedLog: "",
					},
					{
						id: "linux-failure-with-configured-skip",
						windowsCi: "off",
						ubuntu: "failure",
						windows: "skipped",
						expectedStatus: 1,
						expectedLog: "",
					},
					{
						id: "windows-failure-with-off",
						windowsCi: "off",
						ubuntu: "success",
						windows: "failure",
						expectedStatus: 1,
						expectedLog: "",
					},
					{
						id: "windows-cancelled-with-off",
						windowsCi: "off",
						ubuntu: "success",
						windows: "cancelled",
						expectedStatus: 1,
						expectedLog: "",
					},
				];
				const stepBody = checkStep.run
					.replaceAll("${{ needs.test-ubuntu.result }}", "$UBUNTU_RESULT")
					.replaceAll("${{ needs.test-windows.result }}", "$WINDOWS_RESULT");
				const harness = [
					"run_gate() {",
					'  WINDOWS_CI="$1" UBUNTU_RESULT="$2" WINDOWS_RESULT="$3" /bin/bash --noprofile --norc -e -c "$GATE_SCRIPT"',
					"}",
					...cases.map(
						(entry) =>
							`out="$(run_gate '${entry.windowsCi}' '${entry.ubuntu}' '${entry.windows}' 2>&1)" && status=0 || status=$?; printf '===CASE:${entry.id}:%s===\\n%s\\n===END===\\n' "$status" "$out"`,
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
					expect(output, entry.id).toContain(`test-ubuntu: ${entry.ubuntu}`);
					expect(output, entry.id).toContain(`test-windows: ${entry.windows}`);
					expect(output, entry.id).not.toContain("All Build & test legs passed.");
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
