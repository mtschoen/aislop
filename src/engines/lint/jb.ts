import fs from "node:fs";
import path from "node:path";
import { DEFAULT_CONFIG } from "../../config/defaults.js";
import { projectRelativePosix } from "../../utils/paths.js";
import { runSubprocess, SubprocessTimeoutError } from "../../utils/subprocess.js";
import { resolveBundledJbSettings, resolveToolBinary } from "../../utils/tooling.js";
import { findJbTargets, projectsSkippedNotice } from "../dotnet-targets.js";
import { runEngineMsbuildPass } from "../msbuild-serial.js";
import type {
	AnalyzerExecution,
	AnalyzerRunResult,
	Diagnostic,
	EngineContext,
	Severity,
} from "../types.js";
import { describeBuildFailureOutput } from "./build-failure-detail.js";
import { resolveCppLintConfig } from "./cppcheck.js";
import {
	buildExecution,
	type CsharpProjectInventory,
	createCsharpProjectInventory,
	toRelative,
} from "./csharp-execution.js";
import { unrestoredProjectFailures } from "./csharp-strict-evaluation.js";
import { JB_CACHES_HOME_VARIABLE, type JbCacheSession, resolveJbIdentity } from "./jb-cache.js";
import { projectNameInScope } from "./jb-scope.js";
import { jbScopeFailures } from "./jb-scope-check.js";
import { type JbTargetRequest, runJbTarget, targetFailure } from "./jb-target.js";
import { withVcxprojSkip } from "./jb-vcxproj-skip.js";
import { decodeEntities, xmlAttribute } from "./xml-entities.js";

const JB_TOOL: AnalyzerExecution["tool"] = "jb inspectcode";

export type JbSeverity = "ERROR" | "WARNING" | "SUGGESTION" | "HINT";

interface JbLanguageOptions {
	excludeTypes: Set<string>;
	severityFloor: JbSeverity;
}

export interface JbParseOptions {
	csharp: JbLanguageOptions;
	cpp: JbLanguageOptions;
}

const SEVERITY_RANK: Record<JbSeverity, number> = { HINT: 0, SUGGESTION: 1, WARNING: 2, ERROR: 3 };

// jb elevates style nits (e.g. CS9191) to ERROR, so an ERROR is not a bug
// signal. Map ERROR/WARNING to aislop "warning" and the advisory tiers to
// "info"; scoring weights the rest.
const toAislopSeverity = (severity: JbSeverity): Severity =>
	SEVERITY_RANK[severity] >= SEVERITY_RANK.WARNING ? "warning" : "info";

const attribute = (tag: string, name: string): string | null => {
	const value = xmlAttribute(tag, name);
	return value !== null ? decodeEntities(value) : null;
};

const asSeverity = (raw: string | null): JbSeverity =>
	raw === "ERROR" || raw === "SUGGESTION" || raw === "HINT" ? raw : "WARNING";

// Regex parse (no XML dependency, matching dotnet.ts). Builds a TypeId->Severity
// map from <IssueType> tags, then maps each <Issue> tag to a Diagnostic whose
// severity is the issue's own Severity attribute, else its type's default.
// Per-language floors and exclude sets are applied by the "Cpp" prefix test.
// A parse exception propagates so the caller records the target as not-run.
export const parseJbXml = (
	xml: string,
	rootDirectory: string,
	options: JbParseOptions,
	// jb writes File relative to the directory of the solution or project it inspected.
	targetDirectory = rootDirectory,
): Diagnostic[] => {
	const severityByType = new Map<string, JbSeverity>();
	const typeTagRe = /<IssueType\b[^>]*\/?>/g;
	let typeTag = typeTagRe.exec(xml);
	while (typeTag !== null) {
		const id = attribute(typeTag[0], "Id");
		if (id) severityByType.set(id, asSeverity(attribute(typeTag[0], "Severity")));
		typeTag = typeTagRe.exec(xml);
	}

	const result: Diagnostic[] = [];
	const issueTagRe = /<Issue\b[^>]*\/?>/g;
	let issueTag = issueTagRe.exec(xml);
	while (issueTag !== null) {
		const tag = issueTag[0];
		issueTag = issueTagRe.exec(xml);
		const typeId = attribute(tag, "TypeId");
		const file = attribute(tag, "File");
		if (!typeId || !file) continue;
		const isCpp = typeId.startsWith("Cpp");
		const langOptions = isCpp ? options.cpp : options.csharp;
		if (langOptions.excludeTypes.has(typeId)) continue;
		// jb writes a Severity on an <Issue> only when a settings layer (such as an
		// .editorconfig promotion) moved it off the <IssueType> default; that
		// per-issue value is the effective one.
		const issueSeverity = attribute(tag, "Severity");
		const severity =
			issueSeverity !== null
				? asSeverity(issueSeverity)
				: (severityByType.get(typeId) ?? "WARNING");
		if (SEVERITY_RANK[severity] < SEVERITY_RANK[langOptions.severityFloor]) continue;

		// jb reports File with backslash separators regardless of host OS, and on
		// Linux path.sep never matches them, so normalize before relativizing to
		// keep diagnostic paths forward-slashed on every OS.
		const reported = file.replace(/\\/g, "/");
		const relative = projectRelativePosix(
			rootDirectory,
			targetDirectory === rootDirectory ? reported : path.resolve(targetDirectory, reported),
		);
		const lineRaw = attribute(tag, "Line");
		result.push({
			filePath: relative,
			engine: "lint",
			rule: `jb/${typeId}`,
			severity: toAislopSeverity(severity),
			message: attribute(tag, "Message") ?? "",
			help: "",
			line: lineRaw ? Number(lineRaw) : 1,
			column: 1,
			category: isCpp ? "C++ Lint" : "C# Lint",
			fixable: false,
		});
	}
	return result;
};

interface CsharpLintConfig {
	projectEvaluation: boolean;
	jb: boolean;
	roslynator: boolean;
	jbSeverityFloor: JbSeverity;
	jbExcludeTypes: string[];
	jbProjects?: string;
	msbuildProperties: string[];
}

const CSHARP_LINT_DEFAULTS: CsharpLintConfig = {
	projectEvaluation: false,
	jb: true,
	roslynator: true,
	jbSeverityFloor: "WARNING",
	jbExcludeTypes: ["InconsistentNaming"],
	msbuildProperties: [],
};

export const resolveCsharpLintConfig = (context: EngineContext): CsharpLintConfig => {
	const raw = context.config.lint.csharp;
	if (!raw) return { ...CSHARP_LINT_DEFAULTS };
	return {
		projectEvaluation: raw.projectEvaluation === true,
		jb: raw.jb,
		roslynator: raw.roslynator,
		jbSeverityFloor: raw.jbSeverityFloor,
		jbExcludeTypes: raw.jbExcludeTypes,
		jbProjects: raw.jbProjects,
		msbuildProperties: raw.msbuildProperties ?? [],
	};
};

// XML comments carry no report structure; an unterminated one runs to the end.
const stripXmlComments = (xml: string): string => xml.replace(/<!--[\s\S]*?(?:-->|$)/g, "");

// jb omits <Project> elements from a report without findings, so a clean
// solution writes a well-formed <Report> with an empty <Issues /> section.
// Completeness is structural: an opened <Report> holding either a
// self-closing <Issues /> or an <Issues> section closed by </Issues>, with
// </Report> ending the document. A bounded shape check, not an XML parser. A
// missing or truncated report (cold cache, killed process) fails it and is
// discarded. See reference_jb_inspectcode_cache.
const COMPLETE_REPORT_SHAPE =
	/<Report\b(?:[^>]*[^/>])?>[\s\S]*?(?:<Issues\b[^>]*\/>|<Issues\b(?:[^>]*[^/>])?>[\s\S]*<\/Issues\s*>)[\s\S]*<\/Report\s*>\s*$/;

const reportLooksComplete = (report: string): boolean => COMPLETE_REPORT_SHAPE.test(report);

const reportHasProject = (report: string): boolean => /<Project\b/.test(report);

// Pick the lower of two severity floors so the inspectcode pre-filter lets both
// languages' issues through; parseJbXml re-applies each language's floor authoritatively.
const minSeverityFloor = (a: JbSeverity, b: JbSeverity): JbSeverity =>
	SEVERITY_RANK[a] <= SEVERITY_RANK[b] ? a : b;

const analyzeJbTarget = async (
	context: EngineContext,
	request: JbTargetRequest,
	session: JbCacheSession,
): Promise<AnalyzerRunResult & { stdout?: string; stderr?: string }> => {
	const {
		jb,
		settings,
		parseOptions,
		coarseFloor,
		projectScope,
		includeCsharp,
		includeCpp,
		target,
	} = request;
	const inheritedFd = session.persistent ? session.lockFd : undefined;
	try {
		const outputPath = path.join(session.reportDirectory, "report.xml");
		// Remove any prior attempt's report so a failed cold retry cannot inherit it.
		fs.rmSync(outputPath, { force: true });
		const args = [
			"inspectcode",
			target,
			"--format=Xml",
			`--output=${outputPath}`,
			`--caches-home=${session.cachesHome}`,
			// Coarse pre-filter only; parseJbXml re-applies per-language floors.
			`--severity=${coarseFloor}`,
		];
		if (settings) args.push(`--settings=${settings}`);
		if (projectScope) args.push(`--project=${projectScope}`);
		for (const property of request.msbuildProperties) {
			args.push(`--properties:${property}`);
		}
		if (includeCsharp) {
			// Solution-wide analysis ensures cross-project symbol usage is indexed,
			// preventing spurious UnusedAutoPropertyAccessor.Global / UnusedMember.Global
			// findings on cold caches.
			args.push("--swea");
		}
		// C++-only inspection does not require an MSBuild build pass. C# inspections
		// require the build pass for project model and intermediate assemblies, and a
		// kept cache never runs with --no-build (a stale project model); the persistent
		// cache is only opened for C# inspections.
		if (includeCpp && !includeCsharp) {
			args.push("--no-build");
		}
		// jb is slow (solution-wide, with build): lint.jbTimeout, ten minutes by default.
		const timeout = context.config.lint.jbTimeout ?? DEFAULT_CONFIG.lint.jbTimeout;
		// Reusable build servers could inherit the lock and keep it after InspectCode exits.
		const env =
			inheritedFd === undefined
				? undefined
				: { UseSharedCompilation: "false", MSBUILDDISABLENODEREUSE: "1" };
		const runJb = () =>
			runSubprocess(jb, args, { cwd: context.rootDirectory, timeout, env, inheritedFd });
		// The C# inspection builds the solution through MSBuild; C++ with --no-build does not.
		const result = includeCsharp
			? await runEngineMsbuildPass(context, "jb inspectcode", target, runJb)
			: await runJb();
		if (!fs.existsSync(outputPath)) {
			throw new Error(
				`no report written (exit code ${result.exitCode}): ${describeBuildFailureOutput(result)}`,
			);
		}
		const xml = fs.readFileSync(outputPath, "utf-8");
		const report = stripXmlComments(xml);
		if (!reportLooksComplete(report))
			throw new Error("incomplete report: no closed Report and Issues elements");
		// A report naming a finding-bearing project is accepted at any exit code
		// (the nonzero diagnostic exit policy). A clean report proves nothing on
		// its own, so it counts only after a successful exit.
		if (!reportHasProject(report) && result.exitCode !== 0) {
			throw new Error(
				`clean report after unsuccessful exit (exit code ${result.exitCode}): ${describeBuildFailureOutput(result)}`,
			);
		}
		return {
			diagnostics: parseJbXml(
				xml,
				context.rootDirectory,
				parseOptions,
				path.dirname(path.resolve(context.rootDirectory, target)),
			),
			failures: [],
			stdout: result.stdout,
			stderr: result.stderr,
		};
	} catch (error) {
		// Shutdown grace can expire before the writer stops. Do not wipe its cache on timeout.
		if (inheritedFd !== undefined && error instanceof SubprocessTimeoutError) throw error;
		return {
			diagnostics: [],
			failures: includeCsharp ? [targetFailure(context, request, error)] : [],
		};
	}
};

export const buildJbProjectScope = (
	csharpProjects: string | undefined,
	cppProjects: string | undefined,
): string | undefined => {
	const parts = [csharpProjects, cppProjects].filter((p): p is string => !!p && p.length > 0);
	return parts.length > 0 ? parts.join(";") : undefined;
};

export const runJbLint = async (
	context: EngineContext,
	options: { includeCsharp: boolean; includeCpp: boolean },
	inventory?: CsharpProjectInventory,
): Promise<AnalyzerRunResult> => {
	const csharpInventory = inventory ?? createCsharpProjectInventory(context);
	const selection = findJbTargets(context, csharpInventory);
	const csharp = resolveCsharpLintConfig(context);
	const cpp = resolveCppLintConfig(context);
	const projectScope = buildJbProjectScope(
		options.includeCsharp ? csharp.jbProjects : undefined,
		options.includeCpp ? cpp.jbProjects : undefined,
	);
	const failures = options.includeCsharp
		? unrestoredProjectFailures(context, JB_TOOL, selection, (projectPath) =>
				projectNameInScope(path.basename(projectPath, path.extname(projectPath)), projectScope),
			)
		: [];
	// Only the C# side owns the notice: a C++-only inspection has no stake in
	// skipped .csproj projects (and would misattribute them to C++ lint).
	const notice = options.includeCsharp
		? projectsSkippedNotice(selection, context.rootDirectory)
		: [];
	if (selection.targets.length === 0) {
		return {
			diagnostics: notice,
			failures,
			executions: options.includeCsharp
				? [
						{
							...buildExecution(context, {
								tool: JB_TOOL,
								failureReasons: [],
								targets: [],
								analyzedProjects: [],
								elapsed: 0,
								inventory: csharpInventory,
							}),
							status: "not-selected",
							reason: "no solution or restored project targets",
						},
					]
				: [],
		};
	}
	const startedAt = Date.now();
	const jbBinary = resolveToolBinary("jb"); // not bundled -> resolves to "jb" on PATH
	const settings = resolveBundledJbSettings();

	const coarseFloor = minSeverityFloor(
		options.includeCsharp ? csharp.jbSeverityFloor : "ERROR",
		options.includeCpp ? cpp.jbSeverityFloor : "ERROR",
	);
	const parseOptions: JbParseOptions = {
		csharp: {
			excludeTypes: new Set(csharp.jbExcludeTypes),
			severityFloor: csharp.jbSeverityFloor,
		},
		cpp: {
			excludeTypes: new Set(cpp.jbExcludeTypes),
			severityFloor: cpp.jbSeverityFloor,
		},
	};

	const diagnostics: Diagnostic[] = [];
	const analyzedProjects: string[] = [];
	const jbIdentity =
		options.includeCsharp && process.env[JB_CACHES_HOME_VARIABLE]?.trim()
			? await resolveJbIdentity(jbBinary, context.rootDirectory, runSubprocess)
			: null;
	for (const target of selection.targets) {
		const result = await runJbTarget(
			context,
			{
				jb: jbBinary,
				settings,
				parseOptions,
				coarseFloor,
				projectScope,
				includeCsharp: options.includeCsharp,
				includeCpp: options.includeCpp,
				msbuildProperties: options.includeCsharp ? csharp.msbuildProperties : [],
				target,
				jbIdentity,
				csharpInventory,
			},
			withVcxprojSkip(analyzeJbTarget),
		);
		diagnostics.push(...result.diagnostics);
		failures.push(...result.failures);
		analyzedProjects.push(...result.analyzedProjects);
	}
	if (options.includeCsharp) {
		failures.push(
			...jbScopeFailures(context, {
				projectScope,
				targets: selection.targets,
				includeCpp: options.includeCpp,
				inventory: csharpInventory,
				alreadyFailed: failures.length > 0,
			}),
		);
	}
	const executions = options.includeCsharp
		? [
				buildExecution(context, {
					tool: JB_TOOL,
					failureReasons: failures.map((failure) => `${failure.target}: ${failure.reason}`),
					targets: selection.targets.map((target) => toRelative(context, target)),
					analyzedProjects,
					elapsed: Date.now() - startedAt,
					inventory: csharpInventory,
				}),
			]
		: [];
	return { diagnostics: [...diagnostics, ...notice], failures, executions };
};
