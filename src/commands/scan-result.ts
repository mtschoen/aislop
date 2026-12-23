import type { EngineName } from "../engines/types.js";
import type { EngineCounts } from "../telemetry/events.js";

/**
 * What a scan hands back to its caller. A scan that stops at an invalid target returns
 * only `exitCode`; the run's counts are present once the engines have run.
 */
export interface ScanCommandResult {
	exitCode: number;
	/** `null` when the score is withheld for lack of coverage. */
	score?: number | null;
	scoreable?: boolean;
	findingCount?: number;
	errorCount?: number;
	warningCount?: number;
	fixableCount?: number;
	engineIssues?: EngineCounts;
	engineTimings?: EngineCounts;
	properties?: { engines_failed: EngineName[] };
}
