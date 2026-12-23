import path from "node:path";
import { type AislopConfig, findConfigDir, RULES_FILE } from "../config/index.js";
import { holdsCsharpInput } from "../engines/lint/csharp-scope.js";
import type { SkippableEngine } from "../engines/lint/skippable-engines.js";
import { shouldRunDependencyAudit } from "../engines/security/audit.js";
import type { EngineConfig, EngineResult } from "../engines/types.js";
import {
	detectManifestLanguages,
	detectSourceLanguages,
	discoverProject,
	type Language,
} from "../utils/discover.js";
import { resetGitIgnoreSnapshots } from "../utils/git-ignore.js";
import { readAislopIgnorePatterns } from "../utils/source-files.js";
import { applySuppressions } from "../utils/suppress.js";
import { runEnginesWithProgress } from "./scan-engine-runner.js";
import { collectScanFileScope, type ScanFileScope, type ScanScopeMode } from "./scan-file-scope.js";

export interface PreparedScan {
	resolvedDir: string;
	excludePatterns: string[];
	scanScope: ScanFileScope;
	projectInfo: Awaited<ReturnType<typeof discoverProject>>;
	dependencyAuditLanguages: Language[];
}

// A .csproj, .props or markup change is not a source file, so a scoped language
// list built from source files can miss that the C# passes have work to do.
const withChangedCsharpProject = (
	languages: Language[],
	scanScope: ScanFileScope,
	manifestLanguages: Language[],
): Language[] => {
	if (scanScope.dependencyAuditScope !== "files" || languages.includes("csharp")) return languages;
	if (!holdsCsharpInput(scanScope.trackedArtifactFiles ?? [])) return languages;
	const isCsharpProject =
		manifestLanguages.includes("csharp") ||
		detectSourceLanguages(scanScope.projectFiles).includes("csharp");
	return isCsharpProject ? [...languages, "csharp"] : languages;
};

export const prepareScan = async (
	resolvedDir: string,
	config: AislopConfig,
	mode: ScanScopeMode,
): Promise<PreparedScan> => {
	const excludePatterns = [...config.exclude, ...readAislopIgnorePatterns(resolvedDir)];
	// Scope collection reads gitignore state before discoverProject refreshes it, and the
	// interactive loop keeps one process alive across scans - reset so this pass cannot
	// reuse a snapshot an earlier command left behind.
	resetGitIgnoreSnapshots();
	const scanScope = collectScanFileScope({
		excludePatterns,
		includePatterns: config.include,
		mode,
		rootDirectory: resolvedDir,
	});
	const discoveredProject = await discoverProject(resolvedDir, excludePatterns, {
		audit:
			config.security.audit &&
			config.engines.security !== false &&
			shouldRunDependencyAudit({ rootDirectory: resolvedDir, ...scanScope }),
		includePatterns: config.include,
		sourceFiles: scanScope.files,
	});
	const scopedLanguages = detectSourceLanguages([...scanScope.files, ...scanScope.testFiles]);
	const dependencyAuditLanguages = detectManifestLanguages(resolvedDir);
	const languages = withChangedCsharpProject(
		scopedLanguages.length > 0 ? scopedLanguages : discoveredProject.languages,
		scanScope,
		dependencyAuditLanguages,
	);
	return {
		resolvedDir,
		excludePatterns,
		scanScope,
		projectInfo: {
			...discoveredProject,
			languages,
		},
		dependencyAuditLanguages,
	};
};

export const runScanEngines = async (
	prepared: PreparedScan,
	config: AislopConfig,
	machineOutput: boolean,
	invokingCommand: "ci" | "scan" = "scan",
	options?: {
		restrictKnipToSelectedFiles?: boolean;
		skippedEngines?: readonly SkippableEngine[];
	},
): Promise<{ results: EngineResult[]; suppressedCount: number }> => {
	const { resolvedDir, scanScope, projectInfo } = prepared;
	const configDir = findConfigDir(resolvedDir);
	const rulesPath = configDir ? path.join(configDir, RULES_FILE) : undefined;
	const engineConfig: EngineConfig = {
		overrides: config.overrides,
		rules: config.rules,
		imports: config.imports,
		quality: config.quality,
		security: config.security,
		lint: config.lint,
		format: config.format,
		aiSlop: config.aiSlop,
		architectureRulesPath: config.engines.architecture ? rulesPath : undefined,
	};

	const rawResults = await runEnginesWithProgress(
		{
			rootDirectory: resolvedDir,
			languages: projectInfo.languages,
			frameworks: projectInfo.frameworks,
			dependencyAuditFiles: scanScope.dependencyAuditFiles,
			dependencyAuditLanguages: prepared.dependencyAuditLanguages,
			dependencyAuditScope: scanScope.dependencyAuditScope,
			restrictKnipToSelectedFiles: options?.restrictKnipToSelectedFiles,
			invokingCommand,
			skippedEngines: options?.skippedEngines,
			files: scanScope.files,
			excludePatterns: prepared.excludePatterns,
			includePatterns: config.include,
			testFiles: scanScope.testFiles,
			projectFiles: scanScope.projectFiles,
			trackedArtifactFiles: scanScope.trackedArtifactFiles,
			installedTools: projectInfo.installedTools,
			config: engineConfig,
		},
		config.engines,
		machineOutput,
	);

	// Rule severities were already applied per file inside runEngines.
	return applySuppressions(rawResults, resolvedDir);
};
