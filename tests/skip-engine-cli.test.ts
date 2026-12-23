import { spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { removeFixtureDirectory } from "./helpers/remove-fixture-directory.js";
import { makeStandaloneTempDir } from "./helpers/standalone-temp.js";

const runCli = (args: string[], cwd: string) =>
	spawnSync(process.execPath, [path.resolve("dist/cli.js"), ...args], {
		cwd,
		encoding: "utf8",
		env: {
			...process.env,
			AISLOP_NO_TELEMETRY: "1",
			DO_NOT_TRACK: "1",
			CI: "1",
			NO_COLOR: "1",
		},
	});

describe("--skip-engine command line", () => {
	let root: string;
	beforeEach(() => {
		root = makeStandaloneTempDir("aislop-skip-engine-cli-");
		fs.writeFileSync(
			path.join(root, "index.ts"),
			"export const sum = (a: number, b: number): number => a + b;\n",
		);
	});
	afterEach(() => removeFixtureDirectory(root));

	it.each([["ci"], ["scan"]])("%s rejects an unknown engine as a usage error", (command) => {
		const result = runCli([command, ".", "--skip-engine", "lint.csharp.nope"], root);
		expect(result.status).toBe(1);
		expect(result.stdout).toBe("");
		expect(result.stderr).toContain('Unknown engine "lint.csharp.nope"');
		expect(result.stderr).toContain("lint.csharp.jb, lint.cpp.jb, lint.csharp.roslynator");
	});

	it.each([
		["ci", ""],
		["scan", " , "],
	])("%s rejects an empty engine list as a usage error", (command, value) => {
		const result = runCli([command, ".", "--skip-engine", value], root);
		expect(result.status).toBe(1);
		expect(result.stdout).toBe("");
		expect(result.stderr).toContain("No engines specified for --skip-engine");
	});

	it("ci reports every skipped engine in the JSON report and leaves the others running", () => {
		const result = runCli(
			[
				"ci",
				".",
				"--skip-engine",
				"lint.csharp.jb,lint.cpp.jb",
				"--skip-engine",
				"lint.csharp.roslynator",
			],
			root,
		);
		expect(result.status).toBe(0);
		const report = JSON.parse(result.stdout);
		expect(report.skippedByRequest).toEqual([
			"lint.cpp.jb",
			"lint.csharp.jb",
			"lint.csharp.roslynator",
		]);
		expect(report.engines["ai-slop"].skipped).toBe(false);
		expect(result.stderr).toContain("Scan partial by request");
	});

	it("scan reports the partial marker in SARIF without analyzer execution records", () => {
		const result = runCli(["scan", ".", "--sarif", "--skip-engine", "lint.cpp.jb"], root);
		expect(result.status).toBe(0);
		const report = JSON.parse(result.stdout);
		const invocation = report.runs[0].invocations[0];
		expect(invocation.properties.skippedByRequest).toEqual(["lint.cpp.jb"]);
		expect(invocation.properties.analyzerExecutions).toBeUndefined();
	});

	it("ci without the option has no skipped marker", () => {
		const report = JSON.parse(runCli(["ci", "."], root).stdout);
		expect(report.skippedByRequest).toBeUndefined();
	});
});
