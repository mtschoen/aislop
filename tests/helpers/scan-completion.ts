import type { scanCommand } from "../../src/commands/scan.js";

/**
 * scanCommand declares only `exitCode` in its return type, while the object it returns
 * also carries the run's counts. This names the extra fields the tests assert on.
 */
type ScanCompletion = Awaited<ReturnType<typeof scanCommand>> & {
	score: number | null;
	scoreable: boolean;
	engineTimings: Record<string, number>;
};

export const asScanCompletion = (result: { exitCode: number }): ScanCompletion =>
	result as ScanCompletion;
