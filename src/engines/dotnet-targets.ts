import fs from "node:fs";
import path from "node:path";
import { isPathExcluded, normalizeExcludePatterns } from "../utils/exclude.js";
import { dropGitIgnoredPaths } from "../utils/git-ignore.js";
import { toPosix } from "../utils/paths.js";
import { tryParseSolutionProjects } from "./solution-projects.js";
import type { Diagnostic, EngineContext } from "./types.js";

// Build-output and vendor directories that never hold first-party project files.
const IGNORED_DIRECTORIES = new Set(["bin", "obj", "node_modules", ".git", ".vs"]);

// Drop project files under a user-excluded path so excluded projects (vendored
// submodules, `.claude/` scratch) are never restored or analyzed - the diagnostic
// post-filter would discard their findings anyway, and skipping them here also
// keeps them out of the projects-skipped notice and off the restore critical path.
const dropExcludedProjects = (
	root: string,
	projects: string[],
	excludePatterns?: string[],
): string[] => {
	if (!excludePatterns || excludePatterns.length === 0) return projects;
	const normalized = normalizeExcludePatterns(excludePatterns);
	if (normalized.length === 0) return projects;
	return projects.filter(
		(project) => !isPathExcluded(toPosix(path.relative(root, project)), normalized),
	);
};

// Recursively collect every .csproj under `root`, skipping the directories above.
export const collectCsprojFiles = (root: string): string[] => {
	const results: string[] = [];
	const walk = (directory: string): void => {
		let entries: fs.Dirent[];
		try {
			entries = fs.readdirSync(directory, { withFileTypes: true });
		} catch {
			return;
		}
		for (const entry of entries) {
			const fullPath = path.join(directory, entry.name);
			if (entry.isDirectory()) {
				if (!IGNORED_DIRECTORIES.has(entry.name)) walk(fullPath);
			} else if (entry.name.endsWith(".csproj")) {
				results.push(fullPath);
			}
		}
	};
	walk(root);
	return results;
};

export const findCsprojFiles = (root: string, excludePatterns?: string[]): string[] => {
	const results = collectCsprojFiles(root);
	// Honor .gitignore: the raw walk would otherwise lint projects under ignored
	// directories (spikes, scratch checkouts) that the git-aware file discovery skips.
	return dropExcludedProjects(root, dropGitIgnoredPaths(root, results), excludePatterns);
};

// Even a restored project costs a full MSBuild workspace load per invocation, so
// an unbounded per-project fan-out (dotnet/runtime has thousands of .csproj files)
// would run for hours. Solutions are exempt: one solution is a single bounded pass.
export const MAXIMUM_PROJECT_TARGETS = 32;

export interface DotnetTargetSelection {
	/** What to analyze: the solution, or restored projects up to the cap. */
	targets: string[];
	/** Projects skipped because they carry no restore evidence. */
	coldProjects: string[];
	/** Restored projects dropped by MAXIMUM_PROJECT_TARGETS. */
	overCapProjects: string[];
}

const emptySelection = (): DotnetTargetSelection => ({
	targets: [],
	coldProjects: [],
	overCapProjects: [],
});

// project.assets.json is written by a successful `dotnet restore`, so its
// presence means the developer or CI already built the project and an MSBuild
// workspace load will be fast and useful. Without it, every build-backed pass
// serially burns its full restore-plus-analyze timeout on the project - the C#
// analogue of clang-tidy gating on compile_commands.json. Two layouts: the SDK
// default (obj/ beside the .csproj) and the arcade-style central layout
// (dotnet/runtime, roslyn, aspnetcore), where Directory.Build.props redirects
// intermediates to <root>/artifacts/obj/<ProjectName>/.
export const findRestoreEvidencePath = (
	csprojPath: string,
	rootDirectory: string,
): string | undefined => {
	const localAssets = path.join(path.dirname(csprojPath), "obj", "project.assets.json");
	if (fs.existsSync(localAssets)) return localAssets;
	const projectName = path.basename(csprojPath, ".csproj");
	const centralAssets = path.join(
		rootDirectory,
		"artifacts",
		"obj",
		projectName,
		"project.assets.json",
	);
	return fs.existsSync(centralAssets) ? centralAssets : undefined;
};

export const hasRestoreEvidence = (csprojPath: string, rootDirectory: string): boolean =>
	findRestoreEvidencePath(csprojPath, rootDirectory) !== undefined;

const selectRestoredProjects = (
	csprojFiles: string[],
	rootDirectory: string,
): DotnetTargetSelection => {
	const restored: string[] = [];
	const coldProjects: string[] = [];
	for (const csproj of csprojFiles) {
		(hasRestoreEvidence(csproj, rootDirectory) ? restored : coldProjects).push(csproj);
	}
	return {
		targets: restored.slice(0, MAXIMUM_PROJECT_TARGETS),
		coldProjects,
		overCapProjects: restored.slice(MAXIMUM_PROJECT_TARGETS),
	};
};

interface TargetInventory {
	visibleProjects: string[];
	excludedProjects: string[];
	gitIgnoredProjects: string[];
}

const relativeProjects = (root: string, projects: string[]): string[] =>
	projects.map((project) => toPosix(path.relative(root, project)));

// The TargetInventory fields, for callers that did not build a C# project inventory.
const scanTargetInventory = (root: string, excludePatterns?: string[]): TargetInventory => {
	const everyProject = collectCsprojFiles(root);
	const nonIgnoredProjects = dropGitIgnoredPaths(root, everyProject);
	const visibleProjects = dropExcludedProjects(root, nonIgnoredProjects, excludePatterns);
	const nonIgnoredSet = new Set(nonIgnoredProjects);
	const visibleSet = new Set(visibleProjects);
	return {
		visibleProjects: relativeProjects(root, visibleProjects),
		excludedProjects: relativeProjects(
			root,
			nonIgnoredProjects.filter((project) => !visibleSet.has(project)),
		),
		gitIgnoredProjects: relativeProjects(
			root,
			everyProject.filter((project) => !nonIgnoredSet.has(project)),
		),
	};
};

// Case-folded on every OS: a solution entry that differs from the file on disk only
// in case still names that project on Windows and macOS, and treating it as a member
// elsewhere only errs toward the per-project path.
const projectKey = (relativeProject: string): string => relativeProject.toLowerCase();

// A solution evaluates the projects it declares, not every .csproj in the tree. A
// gitignored or user-excluded project the solution does not declare (a scratch
// checkout, the CI copy of a tool's own test fixtures) is never loaded by a solution
// pass, so it is no reason to give up the solution's cross-project context.
const solutionDeclaresAny = (
	root: string,
	solution: string,
	relativeProjectPaths: string[],
): boolean => {
	if (relativeProjectPaths.length === 0) return false;
	const parsed = tryParseSolutionProjects(solution, root);
	if (parsed === null) return true;
	const members = new Set(parsed.map((project) => projectKey(project.relativePath)));
	return relativeProjectPaths.some((project) => members.has(projectKey(project)));
};

const findSolutionOrProjects = (
	root: string,
	tool: "roslynator" | "jb" | "format" | "format-gate",
	excludePatterns?: string[],
	inventory?: TargetInventory,
): DotnetTargetSelection => {
	let entries: string[];
	try {
		entries = fs.readdirSync(root);
	} catch {
		return emptySelection();
	}
	let solution: string | undefined;
	for (const extension of [".sln", ".slnx"]) {
		const candidates = entries
			.filter((name) => name.endsWith(extension) && !name.includes(".aislop-nocpp-"))
			.map((name) => path.join(root, name));
		const visibleSolutions = dropGitIgnoredPaths(root, candidates);
		if (visibleSolutions.length > 0) {
			solution = visibleSolutions[0];
			break;
		}
	}

	const projects = inventory ?? scanTargetInventory(root, excludePatterns);
	if (
		solution &&
		!solutionDeclaresAny(root, solution, projects.gitIgnoredProjects) &&
		(!tool.startsWith("format") || !solutionDeclaresAny(root, solution, projects.excludedProjects))
	) {
		return {
			...emptySelection(),
			targets: [solution],
		};
	}
	let visible = projects.visibleProjects;
	if (solution && tool === "format-gate") {
		// An excluded member forbids the solution pass, but does not bring unrelated
		// projects into the gate (or allow the fixer to rewrite them).
		const parsed = tryParseSolutionProjects(solution, root);
		if (!parsed) throw new Error(`Cannot determine formatter scope for ${solution}`);
		const members = new Set(parsed.map((project) => projectKey(project.relativePath)));
		visible = visible.filter((project) => members.has(projectKey(project)));
	}
	const visibleProjects = visible.map((project) => path.resolve(root, project));
	return selectRestoredProjects(visibleProjects, root);
};

// Targets for the Roslynator lint pass. Prefer a single solution (.sln, then
// .slnx): one workspace load with full project-reference context, measured at
// about 40 percent less wall time than one run per project with the same findings
// (issue 286). User excludes are passed to that run by roslynatorExcludeArguments,
// so an excluded member no longer forces per-project runs. Fall back to the
// restored .csproj files only when no solution exists, or when the solution run
// fails (runDotnetLint owns that fallback).
export const findDotnetTargets = (
	context: Pick<EngineContext, "rootDirectory" | "excludePatterns">,
	inventory?: TargetInventory,
): DotnetTargetSelection =>
	findSolutionOrProjects(context.rootDirectory, "roslynator", context.excludePatterns, inventory);

export const findFormatTargets = (
	context: Pick<EngineContext, "rootDirectory" | "excludePatterns">,
): DotnetTargetSelection =>
	findSolutionOrProjects(context.rootDirectory, "format", context.excludePatterns);

export const findFormatGateTargets = (
	context: Pick<EngineContext, "rootDirectory" | "excludePatterns">,
): DotnetTargetSelection =>
	findSolutionOrProjects(context.rootDirectory, "format-gate", context.excludePatterns);

// Targets for the jb (ReSharper CLT) lint pass. Like roslynator, jb inspectcode
// loads a .slnx solution natively, so prefer a single solution target - .sln
// first, then .slnx - for full project-reference context. Inspecting projects one
// at a time loses cross-project symbol resolution and floods CSharpErrors
// ("Cannot resolve symbol", "has no constructors defined"). Fall back to the
// restored .csproj files only when no solution file exists. The solution stays
// the target even when a user exclude names one of its projects (a vendored
// submodule): the orchestrator drops excluded-path diagnostics afterwards, whereas
// abandoning the solution for per-project runs loses cross-project resolution and
// solution-wide usage, and reports paths relative to each project directory.
export const findJbTargets = (
	context: Pick<EngineContext, "rootDirectory" | "excludePatterns">,
	inventory?: TargetInventory,
): DotnetTargetSelection =>
	findSolutionOrProjects(context.rootDirectory, "jb", context.excludePatterns, inventory);

// One advisory notice per lint pass - never one per project - telling the user
// which build-backed C# work was skipped and how to include it. Mirrors
// security/dependency-audit-skipped: visibility loss, not evidence of a defect.
// Roslynator and jb emit identical notices; dedupeCsharpDiagnostics collapses them.
export const projectsSkippedNotice = (
	selection: DotnetTargetSelection,
	rootDirectory: string,
): Diagnostic[] => {
	const skipped = [...selection.coldProjects, ...selection.overCapProjects];
	if (skipped.length === 0) return [];
	const reasons: string[] = [];
	if (selection.coldProjects.length > 0) {
		reasons.push(`${selection.coldProjects.length} with no restore evidence (project.assets.json)`);
	}
	if (selection.overCapProjects.length > 0) {
		reasons.push(
			`${selection.overCapProjects.length} beyond the ${MAXIMUM_PROJECT_TARGETS}-project cap`,
		);
	}
	return [
		{
			filePath: toPosix(path.relative(rootDirectory, skipped[0])),
			engine: "lint",
			rule: "dotnet/projects-skipped",
			severity: "info",
			message: `Build-backed C# lint skipped ${skipped.length} project${
				skipped.length === 1 ? "" : "s"
			}: ${reasons.join("; ")}`,
			help: "Run `dotnet restore` (or a build) for the projects you want analyzed, or add a root .sln so one solution pass covers them.",
			line: 0,
			column: 0,
			category: "C# Lint",
			fixable: false,
		},
	];
};

// Arguments that make one Roslynator solution run honor the user's excludes:
// the normalized exclude globs, plus the path of every solution member (C#, or a
// native .vcxproj) that an exclude matches. Only a project path skips the project
// load; a folder glob alone still loads and analyzes the project. Roslynator
// matches these relative to its working directory, which is the scan root.
export const roslynatorExcludeArguments = (
	rootDirectory: string,
	solution: string,
	excludePatterns?: string[],
): string[] => {
	if (!excludePatterns || excludePatterns.length === 0) return [];
	const normalized = normalizeExcludePatterns(excludePatterns);
	if (normalized.length === 0) return [];
	const members = tryParseSolutionProjects(solution, rootDirectory) ?? [];
	const excludedMembers = members
		.map((member) => member.relativePath)
		.filter((relativePath) => isPathExcluded(relativePath, normalized));
	return ["--exclude", ...new Set([...excludedMembers, ...normalized])];
};
