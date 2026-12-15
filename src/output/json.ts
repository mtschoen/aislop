import type { ScanBaselineSummary } from "../commands/scan-baseline.js";
import type {
	AnalyzerExecution,
	DotnetAuditRecord,
	EngineFailure,
	EngineResult,
} from "../engines/types.js";
import type { ScoreResult } from "../scoring/index.js";
import type { Coverage } from "../utils/discover.js";
import { APP_VERSION } from "../version.js";
import { ENGINE_INFO, type EngineInfo } from "./engine-info.js";
import {
	type AssessedDiagnostic,
	type FindingAssessmentSummary,
	summarizeFindingAssessments,
	withFindingAssessments,
} from "./finding-assessment.js";

interface JsonOutput {
	schemaVersion: string;
	cliVersion: string;
	version: string;
	score: number | null;
	label: string;
	scoreable: boolean;
	coverage: Coverage;
	engines: Record<
		string,
		{
			issues: number;
			skipped: boolean;
			elapsed: number;
			timing?: EngineResult["timing"];
			failed?: true;
			failures?: EngineFailure[];
			executions?: AnalyzerExecution[];
			dotnetAudit?: DotnetAuditRecord[];
			skipReason?: string;
			missingTools?: string[];
		}
	>;
	engineDefinitions: Record<string, EngineInfo>;
	diagnostics: AssessedDiagnostic[];
	findingAssessment: FindingAssessmentSummary;
	summary: {
		errors: number;
		warnings: number;
		fixable: number;
		files: number;
		elapsed: string;
	};
	baseline?: ScanBaselineSummary;
	/** Engines the invoker skipped for this run; absent when none were. */
	skippedByRequest?: string[];
}

export const buildJsonOutput = (
	results: EngineResult[],
	scoreResult: ScoreResult,
	fileCount: number,
	elapsedMs: number,
	coverage: Coverage,
	baseline?: ScanBaselineSummary,
	skippedByRequest: readonly string[] = [],
): JsonOutput => {
	const allDiagnostics = results.flatMap((r) => r.diagnostics);
	const assessedDiagnostics = withFindingAssessments(allDiagnostics);
	const engines: JsonOutput["engines"] = {};

	for (const result of results) {
		engines[result.engine] = {
			issues: result.diagnostics.length,
			skipped: result.skipped,
			elapsed: result.elapsed,
			...(result.timing ? { timing: result.timing } : {}),
			...(result.failed ? { failed: true as const } : {}),
			...(result.failures?.length ? { failures: result.failures } : {}),
			...(result.executions?.length ? { executions: result.executions } : {}),
			...(result.dotnetAudit?.length ? { dotnetAudit: result.dotnetAudit } : {}),
			...(result.skipped && result.skipReason ? { skipReason: result.skipReason } : {}),
			...(result.missingTools?.length ? { missingTools: result.missingTools } : {}),
		};
	}

	return {
		schemaVersion: "2",
		cliVersion: APP_VERSION,
		version: APP_VERSION,
		score: coverage.scoreable ? scoreResult.score : null,
		label: coverage.scoreable ? scoreResult.label : "not scored",
		scoreable: coverage.scoreable,
		coverage,
		engines,
		engineDefinitions: ENGINE_INFO,
		diagnostics: assessedDiagnostics,
		findingAssessment: summarizeFindingAssessments(allDiagnostics),
		summary: {
			errors: allDiagnostics.filter((d) => d.severity === "error").length,
			warnings: allDiagnostics.filter((d) => d.severity === "warning").length,
			fixable: allDiagnostics.filter((d) => d.fixable).length,
			files: fileCount,
			elapsed:
				elapsedMs < 1000 ? `${Math.round(elapsedMs)}ms` : `${(elapsedMs / 1000).toFixed(1)}s`,
		},
		...(baseline ? { baseline } : {}),
		...(skippedByRequest.length > 0 ? { skippedByRequest: [...skippedByRequest] } : {}),
	};
};
