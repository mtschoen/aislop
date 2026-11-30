import fs from "node:fs";
import path from "node:path";
import {
	CONFIG_DIR,
	CONFIG_FILE,
	findConfigDir,
	loadConfig,
	RULES_FILE,
} from "../../config/index.js";
import { runEngines } from "../../engines/orchestrator.js";
import type { Diagnostic, EngineContext, EngineName } from "../../engines/types.js";
import { calculateScore } from "../../scoring/index.js";
import { discoverProject } from "../../utils/discover.js";
import {
	filterEnumeratedProjectFiles,
	filterEnumeratedTestFiles,
	filterProjectDeclarationFiles,
	listProjectFiles,
	readAislopIgnorePatterns,
} from "../../utils/source-files.js";

interface ScopedScanResult {
	diagnostics: Diagnostic[];
	score: number;
	rootDirectory: string;
}

const isWithinDirectory = (rootDirectory: string, candidate: string): boolean => {
	const relative = path.relative(rootDirectory, candidate);
	return (
		relative === "" ||
		(!path.isAbsolute(relative) && relative !== ".." && !relative.startsWith(`..${path.sep}`))
	);
};

const existingAbsolutePaths = (cwd: string, files: string[]): string[] => {
	try {
		const absoluteRoot = path.resolve(cwd);
		const realRoot = fs.realpathSync(cwd);
		return files.flatMap((filePath) => {
			const absolutePath = path.resolve(cwd, filePath);
			if (!isWithinDirectory(absoluteRoot, absolutePath)) return [];

			try {
				if (!fs.statSync(absolutePath).isFile()) return [];
				const realPath = fs.realpathSync(absolutePath);
				return isWithinDirectory(realRoot, realPath) ? [absolutePath] : [];
			} catch {
				return [];
			}
		});
	} catch {
		return [];
	}
};

// The nearest directory at or above `start` that marks a project: a git checkout
// (a ".git" directory or linked-worktree file) or an aislop project config. A bare
// ".aislop" state folder without a config file (the user-level state under the home
// directory) does not count.
const findHookProjectRoot = (start: string): string | null => {
	let current = path.resolve(start);
	while (true) {
		if (
			fs.existsSync(path.join(current, ".git")) ||
			fs.existsSync(path.join(current, CONFIG_DIR, CONFIG_FILE))
		) {
			return current;
		}
		const parent = path.dirname(current);
		if (parent === current) return null;
		current = parent;
	}
};

// True when `cwd` is in a project and, if a file path is given, that file belongs to the
// same project. Hooks that would otherwise enumerate the project (a recursive disk walk
// outside a git checkout) use this to return early for a project-less cwd.
export const isHookTargetInCwdProject = (cwd: string, filePath?: string): boolean => {
	const projectRoot = findHookProjectRoot(cwd);
	if (projectRoot === null) return false;
	if (!filePath) return true;
	return findHookProjectRoot(path.dirname(path.resolve(cwd, filePath))) === projectRoot;
};

// A hook scan enumerates the whole project under `cwd` before it narrows to the
// edited files, and outside a git checkout that enumeration is a recursive disk walk.
// So a file is only handed to the scan when it belongs to the same project as `cwd`:
// a `cwd` in no project (for example the home directory) or an edited file in a
// different, nested project yields no files, and the hook returns without scanning.
export const resolveHookFiles = (cwd: string, files: string[]): string[] => {
	const projectRoot = findHookProjectRoot(cwd);
	if (projectRoot === null) return [];
	return existingAbsolutePaths(cwd, files).filter(
		(filePath) => findHookProjectRoot(path.dirname(filePath)) === projectRoot,
	);
};

export const runScopedScan = async (
	cwd: string,
	filePaths: string[],
): Promise<ScopedScanResult> => {
	const rootDirectory = path.resolve(cwd);
	const config = loadConfig(rootDirectory);
	const excludePatterns = [...config.exclude, ...readAislopIgnorePatterns(rootDirectory)];
	const projectCandidates = listProjectFiles(rootDirectory);
	const projectSourceFiles = filterEnumeratedProjectFiles(
		rootDirectory,
		projectCandidates,
		[],
		excludePatterns,
		config.include,
	);
	const projectTestFiles = filterEnumeratedTestFiles(
		rootDirectory,
		projectCandidates,
		excludePatterns,
		config.include,
	);
	const project = await discoverProject(rootDirectory, excludePatterns, {
		installedTools: {},
		projectFiles: projectCandidates,
		sourceFiles: projectSourceFiles,
	});
	const configDir = findConfigDir(rootDirectory);
	const rulesPath = configDir ? path.join(configDir, RULES_FILE) : undefined;
	const enumeratedPaths = new Set(
		projectCandidates.map((filePath) => path.resolve(rootDirectory, filePath)),
	);
	const scopedCandidates = filePaths.filter((filePath) =>
		enumeratedPaths.has(path.resolve(rootDirectory, filePath)),
	);

	const context: EngineContext = {
		rootDirectory: project.rootDirectory,
		languages: project.languages,
		frameworks: project.frameworks,
		files: filterEnumeratedProjectFiles(
			project.rootDirectory,
			scopedCandidates,
			[],
			excludePatterns,
			config.include,
		),
		testFiles: filterEnumeratedTestFiles(
			project.rootDirectory,
			scopedCandidates,
			excludePatterns,
			config.include,
		),
		projectFiles: [
			...new Set([
				...projectSourceFiles,
				...filterProjectDeclarationFiles(
					project.rootDirectory,
					projectCandidates,
					excludePatterns,
					config.include,
				),
			]),
		],
		trackedArtifactFiles: scopedCandidates,
		excludePatterns,
		includePatterns: config.include,
		installedTools: project.installedTools,
		config: {
			overrides: config.overrides,
			rules: config.rules,
			imports: config.imports,
			quality: config.quality,
			// Agent hooks run automatically when an editor changes a file. Keep this
			// path hook-safe: no network audits, no typecheck subprocesses, and no
			// execution-capable project-local tools.
			security: { audit: false, auditTimeout: 0 },
			lint: { typecheck: false, expoDoctor: false },
			aiSlop: config.aiSlop,
			allowProjectLocalTools: false,
			architectureRulesPath: config.engines.architecture ? rulesPath : undefined,
		},
	};

	const enabled: Record<EngineName, boolean> = {
		format: false,
		lint: false,
		"code-quality": config.engines["code-quality"],
		"ai-slop": config.engines["ai-slop"],
		architecture: config.engines.architecture,
		security: false,
	};

	const results = await runEngines(context, enabled);
	const diagnostics = results.flatMap((result) => result.diagnostics);
	const { score } = calculateScore(
		diagnostics,
		config.scoring.weights,
		config.scoring.thresholds,
		projectSourceFiles.length + projectTestFiles.length,
		config.scoring.smoothing,
		config.scoring.maxPerRule,
	);

	return { diagnostics, score, rootDirectory: project.rootDirectory };
};
