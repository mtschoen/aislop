import path from "node:path";
import { isPathExcluded, normalizeExcludePatterns } from "../../utils/exclude.js";
import { getGitIgnoredPaths } from "../../utils/git-ignore.js";
import type { SolutionProject } from "../solution-projects.js";
import type { AnalyzerExecution, EngineContext, EngineFailure } from "../types.js";
import {
	type CsharpProjectInventory,
	getSolutionIndex,
	isSolutionTarget,
	toRelative,
} from "./csharp-execution.js";
import { findCaseOnlyMatches, findUnmatchedPatterns } from "./jb-scope.js";

const JB_TOOL: AnalyzerExecution["tool"] = "jb inspectcode";

interface JbScopeCheckInput {
	projectScope: string | undefined;
	targets: string[];
	includeCpp: boolean;
	inventory: CsharpProjectInventory;
	/** jb already failed, so a pattern that matches nothing is not hidden. */
	alreadyFailed: boolean;
}

const diskProjects = (inventory: CsharpProjectInventory): SolutionProject[] =>
	[...inventory.allProjects, ...inventory.gitIgnoredProjects].map((relativePath) => {
		const basename = path.posix.basename(relativePath, path.posix.extname(relativePath));
		return { name: basename, basename, relativePath, isCsharp: true };
	});

/**
 * jb exits 0 when one jbProjects pattern selects a project and another selects
 * nothing, so a misspelled pattern would drop projects from a passing run.
 */
export const jbScopeFailures = (
	context: EngineContext,
	input: JbScopeCheckInput,
): EngineFailure[] => {
	const { projectScope, inventory } = input;
	if (!projectScope) return [];
	const solution = input.targets.find(isSolutionTarget);
	const declared = solution ? getSolutionIndex(inventory, solution).projects : [];
	const projects = declared.length > 0 ? declared : diskProjects(inventory);
	const failure = (reason: string): EngineFailure => ({
		tool: JB_TOOL,
		target: solution ? toRelative(context, solution) : ".",
		reason,
	});
	const failures: EngineFailure[] = [];

	const excludePatterns = normalizeExcludePatterns(context.excludePatterns ?? []);
	const candidates = findCaseOnlyMatches(projects, projectScope).filter(
		({ project }) =>
			(project.isCsharp || input.includeCpp) &&
			!isPathExcluded(project.relativePath, excludePatterns),
	);
	const gitIgnored = getGitIgnoredPaths(
		context.rootDirectory,
		candidates.map(({ project }) => project.relativePath),
	);
	const missed = candidates.filter(({ project }) => !gitIgnored.has(project.relativePath));
	if (missed.length > 0) {
		const named = missed
			.map(
				({ project, pattern, spelling }) =>
					`${project.relativePath} (jbProjects pattern "${pattern}" needs the spelling "${spelling}" to select it)`,
			)
			.join(", ");
		failures.push(
			failure(
				`analysis incomplete: jb matches patterns with * case-sensitively and skips ${named}`,
			),
		);
	}

	const unmatched = input.alreadyFailed ? [] : findUnmatchedPatterns(projects, projectScope);
	if (unmatched.length > 0) {
		const quoted = unmatched.map((pattern) => `"${pattern}"`).join(", ");
		failures.push(failure(`analysis incomplete: jbProjects patterns match no project: ${quoted}`));
	}
	return failures;
};
