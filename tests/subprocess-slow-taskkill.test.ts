import childProcess from "node:child_process";
import { EventEmitter } from "node:events";
import { afterEach, describe, expect, it, vi } from "vitest";
import { runSubprocess, terminateActiveChildren } from "../src/utils/subprocess.js";

const fakeProcess = () =>
	Object.assign(new EventEmitter(), {
		pid: 4242,
		exitCode: null,
		signalCode: null,
		kill: vi.fn(() => true),
	});

// Termination is one-way for the process, so this stays in its own test file.
describe("terminateActiveChildren with a slow taskkill", () => {
	const originalPlatform = process.platform;

	afterEach(() => {
		Object.defineProperty(process, "platform", { value: originalPlatform });
		vi.useRealTimers();
		vi.restoreAllMocks();
	});

	it("keeps the parent alive for the tree walk and waits for it to finish", async () => {
		Object.defineProperty(process, "platform", { value: "win32" });
		const child = fakeProcess();
		const taskkill = fakeProcess();
		vi.spyOn(childProcess, "spawn").mockImplementation(
			(command) => (command === "taskkill" ? taskkill : child) as never,
		);
		void runSubprocess("scanner", []);
		vi.useFakeTimers();
		const terminated = vi.fn();

		const termination = terminateActiveChildren().then(terminated);
		await vi.advanceTimersByTimeAsync(5000);
		// Only the liveness probe: killing the parent here would orphan its workers.
		expect(child.kill.mock.calls).toEqual([[0]]);
		expect(terminated).not.toHaveBeenCalled();

		taskkill.emit("close", 0);
		child.emit("close", 0);
		await termination;
		expect(terminated).toHaveBeenCalled();
	});
});
