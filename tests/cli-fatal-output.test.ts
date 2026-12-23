import { spawnSync } from "node:child_process";
import { mkdtempSync, writeFileSync } from "node:fs";
import { rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

const CLI = path.resolve("dist/cli.js");

const preloadSource = (throwStatement: string) => `
const originalOn = process.on.bind(process);
process.on = (event, listener) => {
	const result = originalOn(event, listener);
	if (event === "uncaughtException") setImmediate(() => { ${throwStatement} });
	return result;
};
`;

// Stands a never-finishing process in for the first scanner the CLI starts,
// fails the CLI while it runs, and reports at exit whether it had exited.
const failWhileScannerRunsSource = `
import childProcess from "node:child_process";
import { syncBuiltinESMExports } from "node:module";

const originalSpawn = childProcess.spawn;
let scanner;
childProcess.spawn = (command, args, options) => {
	if (scanner) return originalSpawn(command, args, options);
	scanner = originalSpawn(process.execPath, ["-e", "setInterval(() => {}, 1000)"], options);
	process.nextTick(() => { throw new Error("fatal-during-scan-marker"); });
	return scanner;
};
syncBuiltinESMExports();
process.on("exit", () => {
	const exited = scanner && (scanner.exitCode !== null || scanner.signalCode !== null);
	process.stderr.write("scanner-exited=" + Boolean(exited) + "\\n");
});
`;

describe("CLI fatal error output", () => {
	let dir: string;

	beforeAll(() => {
		dir = mkdtempSync(path.join(tmpdir(), "aislop-fatal-"));
		writeFileSync(
			path.join(dir, "throw.mjs"),
			preloadSource('throw new Error("fatal-uncaught-marker");'),
		);
		writeFileSync(
			path.join(dir, "reject.mjs"),
			preloadSource('Promise.reject(new Error("fatal-rejection-marker"));'),
		);
		writeFileSync(path.join(dir, "during-scan.mjs"), failWhileScannerRunsSource);
	});

	afterAll(async () => {
		// The job object ends any leftover scanner only after the CLI has exited.
		// fs.rmSync gives up on EBUSY without retrying on Node 22.19; the promise API retries.
		await rm(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
	});

	const runWithPreload = (preload: string) =>
		spawnSync(
			process.execPath,
			["--import", pathToFileURL(path.join(dir, preload)).href, CLI, "scan", dir, "--json"],
			{
				encoding: "utf8",
				env: {
					...process.env,
					AISLOP_NO_TELEMETRY: "1",
					AISLOP_NO_UPDATE_NOTIFIER: "1",
					DO_NOT_TRACK: "1",
					CI: "1",
					NO_COLOR: "1",
				},
			},
		);

	it.each([
		["uncaught exception", "throw.mjs", "fatal-uncaught-marker"],
		["unhandled rejection", "reject.mjs", "fatal-rejection-marker"],
	])("prints an %s to stderr and exits 1", (_kind, preload, marker) => {
		const result = runWithPreload(preload);
		expect(result.status).toBe(1);
		expect(result.stderr).toContain(marker);
	});

	// A scanner left running keeps its working directory (the scan target) busy
	// after the CLI has exited, which Windows reports as EBUSY on removal.
	it("waits for running scanners to exit before exiting on a fatal error", () => {
		const result = runWithPreload("during-scan.mjs");
		expect(result.status).toBe(1);
		expect(result.stderr).toContain("fatal-during-scan-marker");
		expect(result.stderr).toContain("scanner-exited=true");
	});
});
