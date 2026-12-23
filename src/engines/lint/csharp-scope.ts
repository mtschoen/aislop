import path from "node:path";
import { readScopeDiscoveryFailure } from "../../utils/git.js";
import { projectRelativePosix } from "../../utils/paths.js";
import { isPathIncluded, normalizeIncludePatterns } from "../../utils/source-file-selection.js";
import type { AnalyzerExecution, Diagnostic, EngineContext } from "../types.js";
import {
	type CsharpProjectInventory,
	type CsharpTool,
	notSelectedExecution,
} from "./csharp-execution.js";

export const CSHARP_OUT_OF_SCOPE_REASON = "no C# source or project file in the selected scope";

// Files whose change can alter what the build-backed C# passes report: sources,
// markup compiled to C#, and the MSBuild files that shape the build.
const CSHARP_INPUT_EXTENSIONS = new Set([
	".cs",
	".razor",
	".cshtml",
	".xaml",
	".axaml",
	".csproj",
	".sln",
	".slnx",
	".props",
	".targets",
]);

// Coverage notice about the pass itself, not a finding in the file it names.
const PASS_NOTICE_RULE = "dotnet/projects-skipped";

export interface CsharpScope {
	/** False when a `--staged` / `--changes` scope holds nothing the passes could judge. */
	hasCsharpInput: boolean;
	/** Drop findings from files outside the scope. */
	filter: (diagnostics: Diagnostic[]) => Diagnostic[];
}

/** Whether any of these paths is a C# source or a file that shapes the C# build. */
export const holdsCsharpInput = (filePaths: readonly string[]): boolean =>
	filePaths.some((filePath) => CSHARP_INPUT_EXTENSIONS.has(path.extname(filePath).toLowerCase()));

const UNRESTRICTED: CsharpScope = { hasCsharpInput: true, filter: (diagnostics) => diagnostics };

export const resolveCsharpScope = (context: EngineContext): CsharpScope => {
	// The changed-file list, not `files`: that one holds source extensions only,
	// so a .csproj or .props change never appears in it.
	const changed = context.trackedArtifactFiles;
	if (context.dependencyAuditScope !== "files" || changed === undefined) return UNRESTRICTED;
	// An unknown scope must not turn into a clean zero.
	if (readScopeDiscoveryFailure(changed) !== undefined) return UNRESTRICTED;

	const foldCase = process.platform === "win32" || process.platform === "darwin";
	const key = (relativePath: string): string =>
		foldCase ? relativePath.toLowerCase() : relativePath;
	const relativePaths = changed.map((filePath) =>
		projectRelativePosix(context.rootDirectory, filePath),
	);
	const includePatterns = normalizeIncludePatterns(context.includePatterns ?? []);
	const selected = new Set(
		relativePaths.filter((relativePath) => isPathIncluded(relativePath, includePatterns)).map(key),
	);

	return {
		hasCsharpInput: holdsCsharpInput(relativePaths),
		filter: (diagnostics) =>
			diagnostics.filter(
				(diagnostic) =>
					diagnostic.rule === PASS_NOTICE_RULE || selected.has(key(diagnostic.filePath)),
			),
	};
};

export const outOfScopeExecution = (
	context: EngineContext,
	tool: CsharpTool,
	inventory?: CsharpProjectInventory,
): AnalyzerExecution => notSelectedExecution(context, tool, CSHARP_OUT_OF_SCOPE_REASON, inventory);
