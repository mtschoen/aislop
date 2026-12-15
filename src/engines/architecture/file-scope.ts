import path from "node:path";
import { normalizeExcludePatterns } from "../../utils/exclude.js";
import { isGeneratedArtifactFile } from "../../utils/generated-files.js";
import { getIgnoredPaths } from "../../utils/git-ignore.js";
import { createGlobMatcher } from "../../utils/globs.js";
import {
	EXCLUDED_SOURCE_DIRECTORIES,
	isInExcludedDirectory,
	isSafeRegularProjectFile,
	isTestFile,
	isWithinProject,
	TEST_EXCLUDED_DIRECTORIES,
	toProjectPath,
} from "../../utils/source-file-policy.js";
import { listProjectFiles, normalizeIncludePatterns } from "../../utils/source-file-selection.js";
import type { EngineContext } from "../types.js";
import type { ArchitectureRule } from "./rule-loader.js";

export interface ArchitectureCandidateFile {
	readonly absolutePath: string;
	readonly relativePath: string;
}

export const getArchitectureCandidateFiles = (
	context: EngineContext,
): ArchitectureCandidateFile[] => {
	const rawFiles =
		context.trackedArtifactFiles !== undefined
			? context.trackedArtifactFiles
			: listProjectFiles(context.rootDirectory);

	const seen = new Set<string>();
	const withinProject: ArchitectureCandidateFile[] = [];
	for (const file of rawFiles) {
		const absolutePath = path.isAbsolute(file) ? file : path.resolve(context.rootDirectory, file);
		const relativePath = toProjectPath(context.rootDirectory, absolutePath);
		if (!isWithinProject(relativePath) || seen.has(relativePath)) continue;
		seen.add(relativePath);
		withinProject.push({ absolutePath, relativePath });
	}

	const ignoredPaths = getIgnoredPaths(
		context.rootDirectory,
		withinProject.map(({ relativePath }) => relativePath),
	);
	const includePatterns = normalizeIncludePatterns(context.includePatterns ?? []);
	const excludePatterns = normalizeExcludePatterns(context.excludePatterns ?? []);
	const matchesInclude =
		includePatterns.length > 0 ? createGlobMatcher(includePatterns, { dot: true }) : null;
	const matchesExclude =
		excludePatterns.length > 0 ? createGlobMatcher(excludePatterns, { dot: true }) : null;

	return withinProject.filter(({ absolutePath, relativePath }) => {
		if (
			!isSafeRegularProjectFile(context.rootDirectory, absolutePath) ||
			ignoredPaths.has(relativePath) ||
			isGeneratedArtifactFile(relativePath)
		) {
			return false;
		}
		if (matchesInclude && !matchesInclude(relativePath)) return false;
		if (matchesExclude && matchesExclude(relativePath)) return false;
		return true;
	});
};

export const isEligibleForRule = (relativePath: string, rule: ArchitectureRule): boolean => {
	if (rule.includeTests === true) {
		return !isInExcludedDirectory(relativePath, TEST_EXCLUDED_DIRECTORIES);
	}
	return (
		!isInExcludedDirectory(relativePath, EXCLUDED_SOURCE_DIRECTORIES) && !isTestFile(relativePath)
	);
};
