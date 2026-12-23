import { afterEach, describe, expect, it, vi } from "vitest";
import { architectureEngine } from "../src/engines/architecture/index.js";
import { runEngines } from "../src/engines/orchestrator.js";
import type { EngineContext } from "../src/engines/types.js";
import { SubprocessTimeoutError } from "../src/utils/subprocess.js";

const context = { rootDirectory: process.cwd(), excludePatterns: [], config: {} } as never;

const onlyArchitecture = {
	format: false,
	lint: false,
	"code-quality": false,
	"ai-slop": false,
	architecture: true,
	security: false,
};

describe("runEngines with a timed-out subprocess", () => {
	afterEach(() => {
		vi.restoreAllMocks();
	});

	it("returns only after the killed process tree has finished exiting", async () => {
		let finishExiting = () => {};
		const terminated = new Promise<void>((resolve) => {
			finishExiting = resolve;
		});
		vi.spyOn(architectureEngine, "run").mockImplementation(async (_context: EngineContext) => {
			throw new SubprocessTimeoutError("Command timed out", "", "", terminated);
		});
		const settled = vi.fn();

		const scan = runEngines(context, onlyArchitecture).then(settled);
		await new Promise((resolve) => setImmediate(resolve));
		expect(settled).not.toHaveBeenCalled();

		finishExiting();
		await scan;
		expect(settled).toHaveBeenCalledWith([expect.objectContaining({ failed: true })]);
	});
});
