import fs from "node:fs";
import path from "node:path";
import { projectRelativePosix } from "../../utils/paths.js";
import { APP_VERSION } from "../../version.js";
import type { AnalyzerExecution, AnalyzerRunResult, EngineContext } from "../types.js";
import {
	type CsharpProjectInventory,
	getSolutionIndex,
	isSolutionTarget,
	toRelative,
} from "./csharp-execution.js";
import { checkSolutionProjectEvidence, parseJbProjectEvidence } from "./csharp-project-evidence.js";
import type { JbParseOptions, JbSeverity } from "./jb.js";
import { type JbCacheInputs, type JbCacheSession, openJbCacheSession } from "./jb-cache.js";
import { findAnalyzerLoadError } from "./jb-load-errors.js";
import { projectNameInScope } from "./jb-scope.js";

const JB_TOOL: AnalyzerExecution["tool"] = "jb inspectcode";

export interface JbTargetRequest {
	jb: string;
	settings: string | null;
	parseOptions: JbParseOptions;
	coarseFloor: JbSeverity;
	projectScope: string | undefined;
	includeCsharp: boolean;
	includeCpp: boolean;
	msbuildProperties: readonly string[];
	target: string;
	jbIdentity: string | null;
	csharpInventory: CsharpProjectInventory;
}

export type AnalyzeJbTarget = (
	context: EngineContext,
	request: JbTargetRequest,
	session: JbCacheSession,
) => Promise<AnalyzerRunResult & { stdout?: string; stderr?: string }>;

export interface JbTargetOutcome extends AnalyzerRunResult {
	analyzedProjects: string[];
}

export const targetFailure = (
	context: EngineContext,
	request: JbTargetRequest,
	error: unknown,
) => ({
	tool: JB_TOOL,
	target: projectRelativePosix(context.rootDirectory, request.target),
	reason: error instanceof Error ? error.message : String(error),
});

// One inspection of one target plus the completeness evidence check, so the
// degraded-model guard can judge a run by everything that makes it fail.
const inspectJbTarget = async (
	context: EngineContext,
	request: JbTargetRequest,
	session: JbCacheSession,
	analyze: AnalyzeJbTarget,
): Promise<JbTargetOutcome> => {
	const { target, includeCsharp, projectScope, csharpInventory } = request;
	const result = await analyze(context, request, session);
	const failures = [...result.failures];
	const loadError = request.includeCsharp
		? findAnalyzerLoadError(result.stdout, result.stderr)
		: null;
	if (failures.length === 0 && loadError) {
		return {
			diagnostics: [],
			failures: [
				targetFailure(
					context,
					request,
					`jb reported an analyzer load error (${loadError}); the inspection is not trustworthy`,
				),
			],
			analyzedProjects: [],
		};
	}
	const analyzedProjects: string[] = [];
	if (failures.length === 0) {
		if (isSolutionTarget(target)) {
			const solution = getSolutionIndex(csharpInventory, target);
			if (includeCsharp) {
				const coverage = await checkSolutionProjectEvidence(
					{
						tool: JB_TOOL,
						rootDirectory: context.rootDirectory,
						solutionPath: target,
						inventory: csharpInventory,
						excludePatterns: context.excludePatterns,
						requireRestoreEvidence: context.config.lint.csharp?.projectEvaluation === true,
						inScope: (projectPath) =>
							(
								solution.byPath.get(projectPath)?.map((project) => project.name) ?? [
									path.posix.basename(projectPath, path.posix.extname(projectPath)),
								]
							).some((name) => projectNameInScope(name, projectScope)),
					},
					parseJbProjectEvidence(result.stdout ?? ""),
				);
				analyzedProjects.push(...coverage.analyzedProjects);
				if (coverage.failure) failures.push(coverage.failure);
			}
		} else if (projectNameInScope(path.basename(target, path.extname(target)), projectScope)) {
			// jb names a project after its project file; --project scopes this run too.
			analyzedProjects.push(toRelative(context, target));
		}
	}
	return { diagnostics: result.diagnostics, failures, analyzedProjects };
};

const jbCacheInputs = (context: EngineContext, request: JbTargetRequest): JbCacheInputs | null => {
	if (!request.includeCsharp || request.jbIdentity === null) return null;
	return {
		rootDirectory: context.rootDirectory,
		target: toRelative(context, request.target),
		jbIdentity: request.jbIdentity,
		settingsContent: request.settings ? fs.readFileSync(request.settings, "utf-8") : "",
		severityFloor: request.coarseFloor,
		projectScope: request.projectScope,
		includeCsharp: request.includeCsharp,
		includeCpp: request.includeCpp,
		msbuildProperties: request.msbuildProperties,
		aislopVersion: APP_VERSION,
	};
};

// Degraded-model guard: a run that restored a persistent cache and then failed,
// or whose report misses a requested project, empties the keyed directory and
// reruns once cold; the second result stands.
export const runJbTarget = async (
	context: EngineContext,
	request: JbTargetRequest,
	analyze: AnalyzeJbTarget,
): Promise<JbTargetOutcome> => {
	let session: JbCacheSession | undefined;
	try {
		session = openJbCacheSession(jbCacheInputs(context, request));
		if (session.notice) console.error(`aislop: ${session.notice}`);
		let outcome = await inspectJbTarget(context, request, session, analyze);
		if (session.persistent && session.restored && outcome.failures.length > 0) {
			console.error(
				`aislop: jb run with restored caches failed (${outcome.failures.map((failure) => failure.reason).join("; ")}); discarding the persistent caches and rerunning once cold`,
			);
			session.discard();
			outcome = await inspectJbTarget(context, request, session, analyze);
		}
		return outcome;
	} catch (error) {
		return {
			diagnostics: [],
			failures: request.includeCsharp ? [targetFailure(context, request, error)] : [],
			analyzedProjects: [],
		};
	} finally {
		session?.close();
	}
};
