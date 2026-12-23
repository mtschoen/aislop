import childProcess from "node:child_process";
import { afterEach, describe, expect, it, vi } from "vitest";
import { runSubprocess, terminateActiveChildren } from "../src/utils/subprocess.js";

// Termination is one-way for the process, so this stays in its own test file.
describe("terminateActiveChildren", () => {
	afterEach(() => {
		vi.restoreAllMocks();
	});

	it("waits for the running child, then neither settles a run nor starts another", async () => {
		const spawn = vi.spyOn(childProcess, "spawn");
		const settled = vi.fn();
		void runSubprocess(process.execPath, ["-e", "setInterval(() => {}, 1000)"]).then(
			settled,
			settled,
		);
		const child = spawn.mock.results[0].value as childProcess.ChildProcess;

		await terminateActiveChildren();

		expect(child.exitCode !== null || child.signalCode !== null).toBe(true);
		spawn.mockClear();
		void runSubprocess(process.execPath, ["-e", ""]).then(settled, settled);
		expect(spawn).not.toHaveBeenCalled();
		expect(settled).not.toHaveBeenCalled();
	});
});
