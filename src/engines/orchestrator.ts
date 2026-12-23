import { performance } from "node:perf_hooks";
import { applyFileOverrides } from "../config/overrides.js";
import { filterExcludedDiagnostics } from "../utils/exclude.js";
import { aiSlopEngine } from "./ai-slop/index.js";
import { architectureEngine } from "./architecture/index.js";
import { runUntilTimedOutTreesExit } from "./await-timed-out-trees.js";
import { codeQualityEngine } from "./code-quality/index.js";
import { dedupeOverlappingComments } from "./comment-dedupe.js";
import { dedupeCSharpAsync } from "./csharp-dedupe.js";
import { formatEngine } from "./format/index.js";
import { lintEngine } from "./lint/index.js";
import { securityEngine } from "./security/index.js";
import { createEngineTiming } from "./timing.js";
import type { Engine, EngineContext, EngineName, EngineResult } from "./types.js";

const ALL_ENGINES: Engine[] = [
	formatEngine,
	lintEngine,
	codeQualityEngine,
	aiSlopEngine,
	architectureEngine,
	securityEngine,
];

export const runEngines = async (
	context: EngineContext,
	enabledEngines: Record<string, boolean>,
	onStart?: (name: EngineName) => void,
	onComplete?: (result: EngineResult) => void,
	now: () => number = () => performance.now(),
): Promise<EngineResult[]> => {
	const engines = ALL_ENGINES.filter((e) => enabledEngines[e.name] !== false);

	const results = await Promise.allSettled(
		engines.map(async (engine) => {
			onStart?.(engine.name);
			const { timing, msbuildTiming, log } = createEngineTiming(
				engine.name,
				now,
				context.invokingCommand === "ci",
			);
			const start = now();
			log("started", 0);

			let result: EngineResult;
			try {
				result = await runUntilTimedOutTreesExit(() => engine.run({ ...context, msbuildTiming }));
				const findingsBeforeExclusion = result.diagnostics.length;
				// Honor the user exclude list uniformly: the build-backed C# engines
				// scan whole projects/solutions and cannot filter their own
				// output, so drop excluded-path diagnostics here before they are
				// counted or reported.
				result.diagnostics = filterExcludedDiagnostics(
					result.diagnostics,
					context.rootDirectory,
					context.excludePatterns,
				);
				const excludedCount = findingsBeforeExclusion - result.diagnostics.length;
				if (excludedCount > 0) {
					process.stderr.write(
						`aislop: Suppressed ${excludedCount} finding(s) under excluded paths (${engine.name})\n`,
					);
				}
				result.elapsed = now() - start;
				result.diagnostics = applyFileOverrides(result.diagnostics, context);
			} catch (error) {
				result = {
					engine: engine.name,
					diagnostics: [],
					elapsed: now() - start,
					skipped: true,
					failed: true,
					skipReason: error instanceof Error ? error.message : String(error),
				};
			}
			result.timing = timing;
			log("finished", result.elapsed);
			onComplete?.(result);
			return result;
		}),
	);

	const finalResults = results.map((r, i) =>
		r.status === "fulfilled"
			? r.value
			: {
					engine: engines[i].name,
					diagnostics: [],
					elapsed: 0,
					skipped: true,
					failed: true,
					skipReason: r.reason instanceof Error ? r.reason.message : String(r.reason),
				},
	);

	return dedupeOverlappingComments(dedupeCSharpAsync(finalResults));
};
