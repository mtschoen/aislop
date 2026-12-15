import type { AislopConfig, DotnetFormatSubcommand } from "../config/schema.js";
import type { Framework, Language } from "../utils/discover.js";
import type { SkippableEngine } from "./lint/skippable-engines.js";
import type { EngineTiming, MsbuildTimingObserver } from "./timing.js";

export type Severity = "error" | "warning" | "info";

export type EngineName =
	| "format"
	| "lint"
	| "code-quality"
	| "ai-slop"
	| "architecture"
	| "security";

export type ChangeContext = "changed-line" | "existing-file-context" | "unknown";

// One advisory behind a vulnerable-dependency finding, as the audit source names it.
export interface DependencyAdvisory {
	id: string;
	aliases?: string[];
}

export interface Diagnostic {
	filePath: string;
	engine: EngineName;
	rule: string;
	severity: Severity;
	message: string;
	help: string;
	line: number;
	column: number;
	category: string;
	fixable: boolean;
	detail?: string;
	changeContext?: ChangeContext;
	baselined?: boolean;
	packageName?: string;
	advisories?: DependencyAdvisory[];
}

export interface EngineFailure {
	tool: string;
	target: string;
	reason: string;
}

// "skipped-by-request" is a pass the invoker switched off for this run (`--skip-engine`);
// "not-selected" is a pass the configuration or the project never selected.
type AnalyzerExecutionStatus = "ran" | "failed" | "not-selected" | "skipped-by-request";

/**
 * Machine-readable record of one C# build-backed pass (jb inspectcode or
 * roslynator). Produced for successful runs and for passes that never ran, so a
 * consumer can tell a clean zero from a skipped or failed pass.
 */
export interface AnalyzerExecution {
	tool: "jb inspectcode" | "roslynator";
	status: AnalyzerExecutionStatus;
	/** Why the pass failed or was not selected; absent for status "ran". */
	reason?: string;
	/** Repository-relative targets handed to the tool. */
	targets: string[];
	/** Repository-relative project paths the tool analyzed. */
	analyzedProjects: string[];
	/** Repository-relative project paths dropped by a user exclude; never analyzed. */
	excludedProjects: string[];
	/** Wall-clock milliseconds the pass took (0 when not selected). */
	elapsed: number;
}

export interface AnalyzerRunResult {
	diagnostics: Diagnostic[];
	failures: EngineFailure[];
	executions?: AnalyzerExecution[];
}

export interface DotnetAuditRecord {
	project: string;
	cacheHit: boolean;
	ageMs?: number;
}

export interface EngineResult {
	engine: EngineName;
	diagnostics: Diagnostic[];
	elapsed: number;
	timing?: EngineTiming;
	skipped: boolean;
	skipReason?: string;
	missingTools?: string[];
	failed?: boolean;
	failures?: EngineFailure[];
	executions?: AnalyzerExecution[];
	dotnetAudit?: DotnetAuditRecord[];
}

export interface EngineContext {
	rootDirectory: string;
	languages: Language[];
	frameworks: Framework[];
	readonly dependencyAuditFiles?: string[];
	readonly dependencyAuditLanguages?: Language[];
	readonly dependencyAuditScope?: "full" | "files";
	readonly restrictKnipToSelectedFiles?: boolean;
	readonly invokingCommand?: "ci" | "scan";
	readonly msbuildTiming?: MsbuildTimingObserver;
	/** Lint sub-engines the invoker switched off for this run only. */
	readonly skippedEngines?: readonly SkippableEngine[];
	files?: string[];
	testFiles?: string[];
	projectFiles?: string[];
	trackedArtifactFiles?: string[];
	includePatterns?: string[];
	// Raw user exclude entries (config `exclude` + `.aislopignore`). The
	// file-scanning engines already start from the excluded file list; this lets
	// the build-backed C# engines - which shell out to tools that scan whole
	// projects - honor the same excludes via a shared diagnostic post-filter.
	excludePatterns?: string[];
	installedTools: Record<string, boolean>;
	config: EngineConfig;
}

export interface EngineConfig {
	readonly overrides?: AislopConfig["overrides"];
	readonly rules?: AislopConfig["rules"];
	readonly imports?: AislopConfig["imports"];
	quality: {
		maxFunctionLoc: number;
		maxFileLoc: number;
		maxNesting: number;
		maxParams: number;
		repeatedLiteralThreshold?: number;
		maxTrackedFileBytes?: number;
	};
	security: {
		audit: boolean;
		auditTimeout: number;
		resolvePythonRequirements?: boolean;
		acceptedAdvisories?: AislopConfig["security"]["acceptedAdvisories"];
	};
	aiSlop?: {
		hardcodedUserPath?: {
			bannedRoots: string[];
			allowedPlaceholders?: string[];
		};
		testSpawnTimeout?: {
			wrapperNames?: string[];
			helperPaths?: string[];
		};
	};
	lint: {
		typecheck: boolean;
		expoDoctor: boolean;
		jbTimeout?: number;
		csharp?: {
			projectEvaluation?: boolean;
			jb: boolean;
			roslynator: boolean;
			jbSeverityFloor: "ERROR" | "WARNING" | "SUGGESTION" | "HINT";
			jbExcludeTypes: string[];
			jbProjects?: string;
			msbuildProperties?: string[];
		};
		cpp?: {
			cppcheck: boolean;
			clangTidy: boolean;
			cppcheckEnable: string;
			jb: boolean;
			jbProjects?: string;
			jbSeverityFloor: "ERROR" | "WARNING" | "SUGGESTION" | "HINT";
			jbExcludeTypes: string[];
		};
	};
	format?: {
		csharp: {
			subcommands: DotnetFormatSubcommand[];
		};
	};
	allowProjectLocalTools?: boolean;
	architectureRulesPath?: string;
}

export interface Engine {
	name: EngineName;
	run(context: EngineContext): Promise<EngineResult>;
}
