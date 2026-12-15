import { formatDotnetAuditCacheAge } from "../engines/security/audit-dotnet-cache.js";
import type { EngineResult } from "../engines/types.js";

/** A run that skipped engines on request is deliberately partial; say so on every output mode. */
export const printSkippedByRequest = (skipped: readonly string[]): void => {
	if (skipped.length === 0) return;
	process.stderr.write(
		`aislop: Scan partial by request; skipped ${skipped.join(", ")} (--skip-engine). The score and gate reflect the engines that ran.\n`,
	);
};

/** Say when a .NET dependency audit reused cached results so it is never mistaken for a live run. */
export const printDotnetAuditCacheHits = (results: EngineResult[]): void => {
	const hits = results.flatMap((result) =>
		(result.dotnetAudit ?? []).filter((entry) => entry.cacheHit),
	);
	if (hits.length === 0) return;
	const summary = hits
		.map((entry) => `${entry.project} (${formatDotnetAuditCacheAge(entry.ageMs ?? 0)} old)`)
		.join(", ");
	process.stderr.write(`aislop: .NET dependency audit used cached result(s): ${summary}\n`);
};

export const engineResultFailed = (result: EngineResult): boolean =>
	Boolean(result.failed) || (result.failures?.length ?? 0) > 0;

/** Keep failure explanations off machine-readable stdout, in every output mode. */
export const printEngineFailures = (results: EngineResult[]): boolean => {
	const failedResults = results.filter(engineResultFailed);
	if (failedResults.length === 0) return false;
	process.stderr.write("aislop: Scan incomplete; the score reflects only completed analysis.\n");
	for (const result of failedResults) {
		if (result.failures?.length) {
			for (const failure of result.failures) {
				process.stderr.write(
					`aislop: ${failure.tool} not-run for ${failure.target}: ${failure.reason}\n`,
				);
			}
		} else {
			process.stderr.write(
				`aislop: ${result.engine} failed: ${result.skipReason ?? "unknown reason"}\n`,
			);
		}
	}
	return true;
};
