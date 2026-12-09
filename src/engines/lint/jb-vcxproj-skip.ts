import fs from "node:fs";
import path from "node:path";
import { projectRelativePosix } from "../../utils/paths.js";
import { decodeSolutionContent, tryParseSolutionProjects } from "../solution-projects.js";
import type { Diagnostic, EngineContext } from "../types.js";
import { resolveCppLintConfig } from "./cppcheck.js";
import { isSolutionTarget } from "./csharp-execution.js";
import type { AnalyzeJbTarget, JbTargetRequest } from "./jb-target.js";
import { targetFailure } from "./jb-target.js";
import { type VisualCppTargetsProbe, visualCppTargetsAvailable } from "./vc-targets-probe.js";

// jb loads every project of a solution and cannot load a .vcxproj without the
// Visual C++ MSBuild targets. When those targets are missing AND C++ inspection
// through jb is off (`lint.cpp.jb` false), the .vcxproj entries are removed from
// a temporary copy of the solution so the C# projects can still be inspected.
// Every other combination runs the original solution unchanged, so a project jb
// cannot load still fails the inspection. `jb inspectcode --exclude` filters
// files, not projects, and excluded projects still load, so it cannot replace
// this.

const SOLUTION_FOLDER_TYPE = "2150e333-8fdc-42a3-9474-1a3956d46de8";
const PROJECT_LINE =
	/^Project\("\{([0-9A-Fa-f-]+)\}"\)\s*=\s*"([^"]*)"\s*,\s*"([^"]*)"\s*,\s*"\{([0-9A-Fa-f-]+)\}"\s*$/;

interface FilteredSolution {
	content: string;
	skippedPaths: string[];
	remainingProjects: number;
}

class SolutionFilterError extends Error {}

const isVcxprojPath = (projectPath: string): boolean =>
	projectPath.toLowerCase().endsWith(".vcxproj");

// A line that opens with a GUID in braces (a configuration-platform line, a
// nesting entry, or a project dependency entry) is dropped when its subject or,
// for `{child} = {parent}` entries, its right-hand side is a removed project.
const referencesRemovedProject = (line: string, removedGuids: Set<string>): boolean => {
	const trimmed = line.trim();
	if (!trimmed.startsWith("{")) return false;
	const subject = trimmed.slice(1, trimmed.indexOf("}")).toLowerCase();
	if (removedGuids.has(subject)) return true;
	const separator = trimmed.indexOf(" = {");
	if (separator < 0) return false;
	const objectGuid = trimmed.slice(separator + 4, trimmed.lastIndexOf("}")).toLowerCase();
	return removedGuids.has(objectGuid);
};

// Fixed .sln grammar: `Project("{type}") = "name", "path", "{guid}"` through
// `EndProject`, with nested sections kept or dropped with their project block.
const filterSolutionText = (text: string, solutionDirectory: string): FilteredSolution => {
	const lines = text.split("\n");
	const removedGuids = new Set<string>();
	const skippedPaths: string[] = [];
	const kept: string[] = [];
	let remainingProjects = 0;
	let insideRemovedBlock = false;
	let insideKeptBlock = false;
	for (const line of lines) {
		const bare = line.replace(/\r$/, "");
		if (insideRemovedBlock || insideKeptBlock) {
			const closes = bare.trim() === "EndProject";
			if (!insideRemovedBlock) kept.push(line);
			if (closes) {
				insideRemovedBlock = false;
				insideKeptBlock = false;
			}
			continue;
		}
		if (bare.trimStart().startsWith("Project(")) {
			const match = PROJECT_LINE.exec(bare.trim());
			if (!match) throw new SolutionFilterError(`unrecognized project line: ${bare.trim()}`);
			const [, typeGuid, , projectPath, projectGuid] = match;
			if (isVcxprojPath(projectPath)) {
				removedGuids.add(projectGuid.toLowerCase());
				skippedPaths.push(path.resolve(solutionDirectory, projectPath.replace(/\\/g, "/")));
				insideRemovedBlock = true;
				continue;
			}
			if (typeGuid.toLowerCase() !== SOLUTION_FOLDER_TYPE) remainingProjects += 1;
			insideKeptBlock = true;
			kept.push(line);
			continue;
		}
		kept.push(line);
	}
	if (insideRemovedBlock || insideKeptBlock) {
		throw new SolutionFilterError("a Project block has no EndProject line");
	}
	// Removed GUIDs are only known after the whole file is read, so the
	// configuration, nesting and dependency lines are dropped in a second pass.
	const filtered = kept.filter((line) => !referencesRemovedProject(line, removedGuids));
	return { content: filtered.join("\n"), skippedPaths, remainingProjects };
};

const skipNotice = (context: EngineContext, target: string, skipped: string[]): Diagnostic => {
	const relativePaths = skipped.map((projectPath) =>
		projectRelativePosix(context.rootDirectory, projectPath),
	);
	return {
		filePath: projectRelativePosix(context.rootDirectory, target),
		engine: "lint",
		rule: "jb/vcxproj-skipped",
		severity: "info",
		message: `jb inspectcode skipped ${relativePaths.length} C++ project${
			relativePaths.length === 1 ? "" : "s"
		} because the Visual C++ MSBuild targets are missing on this host and lint.cpp.jb is off: ${relativePaths.join(", ")}`,
		help: `Run the scan on a host with the Visual C++ build tools, or enable lint.cpp.jb there. Solution: ${projectRelativePosix(context.rootDirectory, target)}`,
		line: 0,
		column: 0,
		category: "C# Lint",
		fixable: false,
	};
};

const filterSolution = (
	context: EngineContext,
	target: string,
): { temporaryPath: string; temporarySettingsPath: string | null; skipped: string[] } | null => {
	const lower = target.toLowerCase();
	if (lower.endsWith(".slnx")) {
		const projects = tryParseSolutionProjects(target, context.rootDirectory);
		if (projects === null) throw new SolutionFilterError("cannot parse the .slnx solution");
		if (!projects.some((project) => isVcxprojPath(project.relativePath))) return null;
		throw new SolutionFilterError(
			"the .slnx solution lists a .vcxproj and aislop filters only .sln solutions",
		);
	}
	const text = decodeSolutionContent(fs.readFileSync(target), false);
	if (text === null) throw new SolutionFilterError("unsupported or invalid solution encoding");
	if (!text.toLowerCase().includes(".vcxproj")) return null;
	const filtered = filterSolutionText(text, path.dirname(target));
	if (filtered.skippedPaths.length === 0) return null;
	if (filtered.remainingProjects === 0) {
		throw new SolutionFilterError("filtering the .vcxproj projects leaves no projects to inspect");
	}
	const directory = path.dirname(target);
	for (const phase of ["before", "after"]) {
		const hook = `${phase}.${path.basename(target)}.targets`;
		if (fs.existsSync(path.join(directory, hook))) {
			throw new SolutionFilterError(`the filtered solution would omit the MSBuild hook ${hook}`);
		}
	}
	const extension = path.extname(target);
	const temporaryPath = path.join(
		directory,
		`${path.basename(target, extension)}.aislop-nocpp-${crypto.randomUUID()}${extension}`,
	);
	fs.writeFileSync(temporaryPath, filtered.content, { encoding: "utf-8", flag: "wx" });
	const settingsPath = `${target}.DotSettings`;
	const temporarySettingsPath = fs.existsSync(settingsPath) ? `${temporaryPath}.DotSettings` : null;
	try {
		if (temporarySettingsPath !== null) {
			fs.copyFileSync(settingsPath, temporarySettingsPath, fs.constants.COPYFILE_EXCL);
		}
	} catch (error) {
		fs.rmSync(temporaryPath, { force: true });
		throw error;
	}
	return { temporaryPath, temporarySettingsPath, skipped: filtered.skippedPaths };
};

const failureResult = (context: EngineContext, request: JbTargetRequest, error: unknown) => {
	const reason = error instanceof Error ? error.message : String(error);
	return {
		diagnostics: [],
		failures: [
			targetFailure(
				context,
				request,
				new Error(`cannot parse or filter the solution to skip .vcxproj projects: ${reason}`),
			),
		],
	};
};

export const withVcxprojSkip =
	(
		analyze: AnalyzeJbTarget,
		probe: VisualCppTargetsProbe = visualCppTargetsAvailable,
	): AnalyzeJbTarget =>
	async (context, request, session) => {
		if (!isSolutionTarget(request.target)) return analyze(context, request, session);
		if (resolveCppLintConfig(context).jb || probe()) return analyze(context, request, session);
		let prepared: ReturnType<typeof filterSolution>;
		try {
			prepared = filterSolution(context, request.target);
		} catch (error) {
			return failureResult(context, request, error);
		}
		if (prepared === null) return analyze(context, request, session);
		try {
			const result = await analyze(
				context,
				{ ...request, target: prepared.temporaryPath },
				session,
			);
			return {
				...result,
				diagnostics: [...result.diagnostics, skipNotice(context, request.target, prepared.skipped)],
				failures: result.failures.map((failure) => ({
					...failure,
					target: projectRelativePosix(context.rootDirectory, request.target),
				})),
			};
		} finally {
			fs.rmSync(prepared.temporaryPath, { force: true });
			if (prepared.temporarySettingsPath !== null) {
				fs.rmSync(prepared.temporarySettingsPath, { force: true });
			}
		}
	};
