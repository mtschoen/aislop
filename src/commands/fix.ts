import fs from "node:fs";
import path from "node:path";
import { performance } from "node:perf_hooks";
import { type AislopConfig, findConfigDir, RULES_FILE } from "../config/index.js";
import { applyFileOverrides } from "../config/overrides.js";
import { runEngines } from "../engines/orchestrator.js";
import { shouldRunDependencyAudit } from "../engines/security/audit.js";
import type { Diagnostic, EngineConfig, EngineResult } from "../engines/types.js";
import { calculateScore } from "../scoring/index.js";
import { withCommandLifecycle } from "../telemetry/index.js";
import { renderDisplayRows } from "../ui/display.js";
import { renderHeader } from "../ui/header.js";
import { LiveRail } from "../ui/live-rail.js";
import { log, renderHintLine } from "../ui/logger.js";
import { theme as defaultTheme, style } from "../ui/theme.js";
import {
	detectManifestLanguages,
	detectSourceLanguages,
	discoverProject,
} from "../utils/discover.js";
import { resetGitIgnoreSnapshots } from "../utils/git-ignore.js";
import { readAislopIgnorePatterns } from "../utils/source-files.js";
import { APP_VERSION } from "../version.js";
import { languageLabelFor } from "./doctor-plan.js";
import { launchAgent, printPrompt } from "./fix-code.js";
import { createEngineContext } from "./fix-context.js";
import {
	type PipelineDeps,
	runAiSlopSteps,
	runDeclarationStep,
	runDependencyStep,
	runForceSteps,
	runFormattingStep,
	runLintSteps,
} from "./fix-pipeline.js";
import { buildFixPlan, skippedFixSteps } from "./fix-plan.js";
import { NO_CHANGES_APPLIED } from "./fix-render.js";
import { collectFixFileScope, fixScopeError } from "./fix-scope.js";
import {
	describePreviewStep,
	describeSkippedStep,
	describeStep,
	type FixStepResult,
	runOneFixStep,
	statusFor,
} from "./fix-steps.js";
import { collectScanFileScope, type ScanFileScope } from "./scan-file-scope.js";
import { buildScanRender } from "./scan.js";

export { buildFixRender } from "./fix-render.js";

const FIX_COMMAND = "fix";
const SKIPPED_STATUS = "skipped" as const;

interface FixOptions {
	verbose: boolean;
	force?: boolean;
	/** Restrict to reversible fixes only (imports, comment removal, safe formatter runs) */
	safe?: boolean;
	dryRun?: boolean;
	changes?: boolean;
	staged?: boolean;
	base?: string;
	/** Agent CLI to launch with remaining issues (e.g. "claude", "codex") */
	agent?: string;
	/** Print the prompt to stdout instead of launching an agent */
	prompt?: boolean;
	showHeader?: boolean;
	printBrand?: boolean;
}

export const buildPostFixVerificationEngines = (
	engines: AislopConfig["engines"],
): AislopConfig["engines"] => ({
	...engines,
	// `fix` should not silently run project-evaluating linters after applying
	// fixes. The lint engine can invoke tools such as cargo clippy, RuboCop,
	// and expo-doctor, which may execute repository-controlled code/config.
	lint: false,
});

const collectPostFixLintDiagnostics = (steps: FixStepResult[]): Diagnostic[] =>
	steps
		.filter((step) => step.name.startsWith("Lint fixes"))
		.flatMap((step) => step.afterDiagnostics ?? []);

const appendPostFixLintResult = (
	results: EngineResult[],
	lintDiagnostics: Diagnostic[],
): EngineResult[] => {
	if (lintDiagnostics.length === 0) return results;
	return [
		...results,
		{
			engine: "lint",
			diagnostics: lintDiagnostics,
			elapsed: 0,
			skipped: false,
		},
	];
};

export const fixCommand = async (
	directory: string,
	config: AislopConfig,
	options: FixOptions = { verbose: false, showHeader: true },
): Promise<{ exitCode: number }> => {
	const resolvedDir = path.resolve(directory);
	const pathExists = fs.existsSync(resolvedDir);

	if (!pathExists || !fs.statSync(resolvedDir).isDirectory()) {
		const msg = !pathExists
			? `Path does not exist: ${resolvedDir}`
			: `Not a directory: ${resolvedDir}`;
		return withCommandLifecycle({ command: FIX_COMMAND, config: config.telemetry }, async () => {
			log.error(msg);
			return { exitCode: 1 };
		});
	}

	if (options.dryRun && (options.agent || options.prompt)) {
		return withCommandLifecycle({ command: FIX_COMMAND, config: config.telemetry }, async () => {
			log.error("--dry-run cannot be combined with an agent handoff or --prompt.");
			return { exitCode: 1 };
		});
	}

	const scopeError = fixScopeError(resolvedDir, options);
	if (scopeError) {
		return withCommandLifecycle({ command: FIX_COMMAND, config: config.telemetry }, async () => {
			log.error(scopeError);
			return { exitCode: 1 };
		});
	}

	const excludePatterns = [...config.exclude, ...readAislopIgnorePatterns(resolvedDir)];
	// Scope collection reads gitignore state before discoverProject refreshes it, and the
	// interactive loop keeps one process alive across fix runs - reset so this pass cannot
	// reuse a snapshot an earlier command left behind.
	resetGitIgnoreSnapshots();
	const scanScope = collectScanFileScope({
		excludePatterns,
		includePatterns: config.include,
		mode: { kind: "full" },
		rootDirectory: resolvedDir,
	});
	const scope = collectFixFileScope(resolvedDir, excludePatterns, config.include, options);
	const discoveredProject = await discoverProject(resolvedDir, excludePatterns, {
		audit:
			!options.safe &&
			config.security.audit &&
			config.engines.security !== false &&
			shouldRunDependencyAudit({ rootDirectory: resolvedDir, ...(scope ?? scanScope) }),
		includePatterns: config.include,
		sourceFiles: scanScope.files,
	});
	const sourceLanguages = detectSourceLanguages([...scanScope.files, ...scanScope.testFiles]);
	const projectInfo =
		sourceLanguages.length > 0
			? { ...discoveredProject, languages: sourceLanguages }
			: discoveredProject;

	return withCommandLifecycle(
		{
			command: FIX_COMMAND,
			config: config.telemetry,
			languages: projectInfo.languages,
			fileCount: projectInfo.sourceFileCount,
			properties: options.dryRun ? { dry_run: true } : undefined,
		},
		() => runFixBody(resolvedDir, config, options, projectInfo, scope),
	);
};

const runFixPipeline = async (deps: PipelineDeps, safe: boolean): Promise<void> => {
	await runAiSlopSteps(deps);
	if (!safe) {
		await runDeclarationStep(deps);
		await runLintSteps(deps);
		await runDependencyStep(deps);
	}
	await runFormattingStep(deps);
	await runForceSteps(deps);
};

const finishDryRun = (input: {
	rail: LiveRail;
	steps: FixStepResult[];
	projectInfo: Awaited<ReturnType<typeof discoverProject>>;
	config: AislopConfig;
	options: FixOptions;
}): { exitCode: number; fixSteps: number; fixResolved: number } => {
	const plan = buildFixPlan(input.projectInfo, input.config, {
		force: Boolean(input.options.force),
		safe: Boolean(input.options.safe),
	});
	const ran = new Set(input.steps.map((step) => step.name));
	for (const step of skippedFixSteps(plan)) {
		if (ran.has(step.name)) continue;
		input.rail.complete({
			status: SKIPPED_STATUS,
			label: describeSkippedStep(step.name, step.reason ?? "skipped"),
		});
	}
	if (input.steps.length === 0 && skippedFixSteps(plan).length === 0) {
		input.rail.complete({ status: SKIPPED_STATUS, label: "No applicable auto-fixers found" });
	}
	input.rail.finish({ footer: "Preview · no changes applied" });
	process.stdout.write(`\n${renderHintLine(NO_CHANGES_APPLIED)}`);
	return {
		exitCode: 0,
		fixSteps: input.steps.length,
		fixResolved: 0,
	};
};

const runFixBody = async (
	resolvedDir: string,
	config: AislopConfig,
	options: FixOptions,
	projectInfo: Awaited<ReturnType<typeof discoverProject>>,
	scope: ScanFileScope | null,
) => {
	const startTime = performance.now();
	const showHeader = options.showHeader !== false;
	const projectName = projectInfo.projectName ?? "project";

	const dryRun = Boolean(options.dryRun);
	if (showHeader) {
		process.stdout.write(
			renderHeader({
				version: APP_VERSION,
				command: dryRun ? "Fix plan" : "Fix run",
				context: [projectName],
				brand: options.printBrand !== false,
			}),
		);
	}

	const safe = Boolean(options.safe);
	const scopedProjectInfo = scope
		? {
				...projectInfo,
				languages: detectSourceLanguages([...scope.files, ...scope.testFiles]),
			}
		: projectInfo;
	const context = createEngineContext(resolvedDir, scopedProjectInfo, config, {
		safe,
		scope: scope ?? undefined,
		dependencyAuditLanguages: detectManifestLanguages(resolvedDir),
	});
	if (scope) {
		process.stdout.write(
			`${renderDisplayRows(
				[
					{
						label: "Scope",
						value: `${scope.files.length + scope.testFiles.length} ${scope.scopeLabel}`,
					},
				],
				{ indent: 1 },
			).join("\n")}\n`,
		);
	}
	const steps: FixStepResult[] = [];
	const isCi = process.env.CI === "true" || process.env.CI === "1";
	const rail = new LiveRail(isCi ? { tty: false } : {});

	const runStep = async (
		name: string,
		detect: () => Promise<Diagnostic[]>,
		applyFix: () => Promise<void>,
	) => {
		rail.start(name);
		const result = await runOneFixStep(name, detect, applyFix, { dryRun });
		steps.push(result);
		rail.complete({
			status: dryRun ? "done" : statusFor(result),
			label: dryRun ? describePreviewStep(result) : describeStep(result),
		});
		return result;
	};

	const skipStep = (name: string, reason: string) => {
		rail.complete({ status: SKIPPED_STATUS, label: describeSkippedStep(name, reason) });
	};

	const pipelineDeps: PipelineDeps = {
		rail,
		context,
		config,
		resolvedDir,
		projectInfo: scopedProjectInfo,
		force: safe ? false : Boolean(options.force),
		safe,
		runStep,
		skipStep,
	};

	await runFixPipeline(pipelineDeps, safe);

	if (dryRun) {
		return finishDryRun({
			rail,
			steps,
			projectInfo: scopedProjectInfo,
			config,
			options,
		});
	}

	const totalResolved = steps.reduce((sum, s) => sum + s.resolvedIssues, 0);

	const configDir = findConfigDir(resolvedDir);
	const rulesPath = configDir ? path.join(configDir, RULES_FILE) : undefined;
	const engineConfig: EngineConfig = {
		overrides: config.overrides,
		rules: config.rules,
		imports: config.imports,
		quality: config.quality,
		security: safe ? { ...config.security, audit: false } : config.security,
		lint: config.lint,
		format: config.format,
		aiSlop: config.aiSlop,
		architectureRulesPath: config.engines.architecture ? rulesPath : undefined,
	};

	rail.start("Verifying results");
	const verificationResults = await runEngines(
		{
			rootDirectory: resolvedDir,
			languages: scopedProjectInfo.languages,
			dependencyAuditLanguages: context.dependencyAuditLanguages,
			frameworks: projectInfo.frameworks,
			excludePatterns: context.excludePatterns,
			includePatterns: context.includePatterns,
			installedTools: context.installedTools,
			config: engineConfig,
			...(scope
				? {
						files: context.files,
						testFiles: context.testFiles,
						projectFiles: context.projectFiles,
						trackedArtifactFiles: context.trackedArtifactFiles,
						dependencyAuditFiles: context.dependencyAuditFiles,
						dependencyAuditScope: context.dependencyAuditScope,
					}
				: {}),
		},
		buildPostFixVerificationEngines(config.engines),
		() => {},
		() => {},
	);
	rail.complete({ status: "done", label: "Verification complete" });
	const scanResults = appendPostFixLintResult(
		verificationResults,
		applyFileOverrides(collectPostFixLintDiagnostics(steps), context),
	);

	const allDiagnostics = scanResults.flatMap((r) => r.diagnostics);
	const scoreResult = calculateScore(
		allDiagnostics,
		config.scoring.weights,
		config.scoring.thresholds,
		scope ? scope.scoreFileCount : projectInfo.sourceFileCount,
		config.scoring.smoothing,
		config.scoring.maxPerRule,
	);

	const errors = allDiagnostics.filter((d) => d.severity === "error").length;
	const warnings = allDiagnostics.filter((d) => d.severity === "warning").length;
	const remaining = errors + warnings;
	const actionableDiagnostics = allDiagnostics.filter((d) => d.severity !== "info");

	// If no fix steps ran at all, emit a single "skipped" rail line so the
	// footer has context. Otherwise the step lines were already emitted live.
	if (steps.length === 0) {
		rail.complete({ status: SKIPPED_STATUS, label: "No applicable auto-fixers found" });
	}

	rail.finish({ footer: `Done · ${totalResolved} fixed · ${remaining} remain` });

	if (!options.agent && !options.prompt) {
		if (totalResolved > 0) {
			const t = defaultTheme;
			const arrow = style(t, "muted", "->");
			process.stdout.write(
				`\n ${style(t, "success", `Resolved ${totalResolved} issue${totalResolved === 1 ? "" : "s"}`)} ${arrow} ${style(t, "success", `${scoreResult.score} / 100 ${scoreResult.label}`)}\n`,
			);
		}
		const language = languageLabelFor(scopedProjectInfo);
		process.stdout.write(
			buildScanRender({
				projectName,
				language,
				fileCount: scope
					? scope.files.length + scope.testFiles.length
					: projectInfo.sourceFileCount,
				results: scanResults,
				diagnostics: actionableDiagnostics,
				score: scoreResult,
				elapsedMs: performance.now() - startTime,
				thresholds: config.scoring.thresholds,
				verbose: options.verbose,
				includeHeader: false,
				printBrand: false,
			}),
		);
	}

	if (options.agent) {
		launchAgent(options.agent, resolvedDir, actionableDiagnostics, scoreResult.score);
		return {
			exitCode: 0,
			score: scoreResult.score,
			fixSteps: steps.length,
			fixResolved: totalResolved,
		};
	}
	if (options.prompt) {
		printPrompt(resolvedDir, actionableDiagnostics, scoreResult.score);
		return {
			exitCode: 0,
			score: scoreResult.score,
			fixSteps: steps.length,
			fixResolved: totalResolved,
		};
	}

	return {
		exitCode: 0,
		score: scoreResult.score,
		findingCount: allDiagnostics.length,
		errorCount: errors,
		warningCount: warnings,
		fixSteps: steps.length,
		fixResolved: totalResolved,
	};
};
