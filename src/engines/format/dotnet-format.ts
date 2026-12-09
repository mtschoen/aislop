import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { z } from "zod/v4";
import { normalizeExcludePatterns } from "../../utils/exclude.js";
import { expandBraceLists } from "../../utils/globs.js";
import { toPosix } from "../../utils/paths.js";
import { runSubprocess } from "../../utils/subprocess.js";
import {
	findDotnetTargets,
	findFormatGateTargets,
	MAXIMUM_PROJECT_TARGETS,
} from "../dotnet-targets.js";
import { runSerializedMsbuildPass } from "../msbuild-serial.js";
import type { Diagnostic, EngineContext } from "../types.js";
import {
	type DotnetFormatPass,
	dotnetFormatPassesFor,
	isGateSelection,
} from "./dotnet-format-subcommands.js";

// `dotnet format <subcommand> --verify-no-changes --report <file>` writes a JSON
// array: [ { FileName, FilePath, FileChanges: [ { LineNumber, CharNumber,
// DiagnosticId, FormatDescription } ] } ]. Exit code is 2 when changes are needed,
// and a successful clean verification writes an empty array. By default we run only
// the `whitespace` subcommand (the direct analogue of gofmt/rustfmt: pure layout):
// the `analyzers` subcommand would overlap the roslynator lint engine, and `style`
// rewrites are noisier than a formatter should be on a repo without a tuned
// .editorconfig, and both load a full MSBuild workspace per target, which costs
// several times what `whitespace` does. A repository whose .editorconfig is tuned
// opts in to `style` and `analyzers` with `format.csharp.subcommands`.

const changeSchema = z.object({
	LineNumber: z.number().int().optional(),
	CharNumber: z.number().int().optional(),
	DiagnosticId: z.string().min(1),
	FormatDescription: z.string().optional(),
});
type DotnetFormatFileChange = z.infer<typeof changeSchema>;
const reportSchema = z.array(
	z
		.object({
			FileName: z.string().optional(),
			FilePath: z.string().optional(),
			FileChanges: z.array(changeSchema),
		})
		.refine((file) => Boolean(file.FilePath ?? file.FileName)),
);

const REPORT_FILENAME = ".aislop-dotnet-format.json";

const toRelativePath = (raw: string, rootDirectory: string): string =>
	toPosix(path.isAbsolute(raw) ? path.relative(rootDirectory, raw) : raw);

// `style` and `analyzers` write FormatDescription as "<severity> <id>: <message>";
// the id travels in the rule, so only the message is kept.
const messageOf = (change: DotnetFormatFileChange, diagnosticId: string): string => {
	const description = change.FormatDescription ?? "";
	const marker = `${diagnosticId}: `;
	const markerIndex = description.indexOf(marker);
	const message = markerIndex === -1 ? description : description.slice(markerIndex + marker.length);
	return message || "dotnet format reported a change";
};

const parseReportFiles = (json: string, strict: boolean): z.infer<typeof reportSchema> => {
	try {
		const parsed = JSON.parse(json);
		if (strict) return reportSchema.parse(parsed);
		return Array.isArray(parsed) ? parsed : [];
	} catch (cause) {
		if (strict) throw new Error("Invalid dotnet format report", { cause });
		return [];
	}
};

const DIAGNOSTIC_SEVERITY_WORDS = ["error", "warning", "info", "hidden"];

// A `style` or `analyzers` change reads "<severity> <id>: <message>"; a whitespace
// change reads as plain prose. The combined report of a plain `dotnet format` run
// holds both, so this fixed spelling is what tells them apart.
const isDiagnosticChange = (change: DotnetFormatFileChange): boolean => {
	const description = change.FormatDescription ?? "";
	return DIAGNOSTIC_SEVERITY_WORDS.some((word) =>
		description.startsWith(`${word} ${change.DiagnosticId}: `),
	);
};

const helpFor = (pass: DotnetFormatPass): string =>
	pass === "all"
		? "Run `aislop fix` to apply the dotnet format fix, where the analyzer offers one"
		: `Run \`aislop fix\` to apply the dotnet format ${pass} fix, where the analyzer offers one`;

// Whitespace changes become one finding per unformatted file (mirroring gofmt),
// not per change - a misformatted file emits dozens of changes that all mean
// "run the formatter". `style` and `analyzers` changes become one finding per
// reported diagnostic, since each carries its own id, position and message.
// `all` is a plain `dotnet format` report holding both kinds. `severity` is
// `error` when the config opted in, because errors are what fail `aislop ci`.
export const parseDotnetFormatReport = (
	json: string,
	rootDirectory: string,
	pass: DotnetFormatPass = "whitespace",
	severity: "warning" | "error" = "warning",
): Diagnostic[] => {
	const seen = new Set<string>();
	const diagnostics: Diagnostic[] = [];
	for (const file of parseReportFiles(json, severity === "error")) {
		const raw = file.FilePath ?? file.FileName;
		if (!raw || !file.FileChanges) continue;
		const filePath = toRelativePath(raw, rootDirectory);
		for (const change of file.FileChanges) {
			const isDiagnostic = pass === "all" ? isDiagnosticChange(change) : pass !== "whitespace";
			if (!isDiagnostic) {
				const key = `${filePath}:whitespace`;
				if (seen.has(key)) continue;
				seen.add(key);
				diagnostics.push({
					filePath,
					engine: "format",
					rule: "csharp-formatting",
					severity,
					message: "C# file is not formatted correctly",
					help: "Run `aislop fix` to auto-format with dotnet format",
					line: 0,
					column: 0,
					category: "Format",
					fixable: true,
				});
				continue;
			}
			const diagnosticId = change.DiagnosticId ?? "unknown";
			const line = change.LineNumber ?? 0;
			const column = change.CharNumber ?? 0;
			const key = `${filePath}:${line}:${column}:${diagnosticId}`;
			if (seen.has(key)) continue;
			seen.add(key);
			diagnostics.push({
				filePath,
				engine: "format",
				rule: `csharp-formatting/${diagnosticId}`,
				severity,
				message: messageOf(change, diagnosticId),
				help: helpFor(pass),
				line,
				column,
				category: "Format",
				// The report names the diagnostic, not whether it has a code fix.
				fixable: false,
			});
		}
	}
	return diagnostics;
};

// The report is scratch state, so it lives outside the tree. Writing it into the
// project meant an unconditional delete of that path, destroying a same-named user file.
const withReportPath = async <T>(run: (reportPath: string) => Promise<T>): Promise<T> => {
	const dir = fs.mkdtempSync(path.join(os.tmpdir(), "aislop-dotnet-format-"));
	try {
		return await run(path.join(dir, REPORT_FILENAME));
	} finally {
		fs.rmSync(dir, { recursive: true, force: true });
	}
};

// Glob syntax aislop accepts that Microsoft.Extensions.FileSystemGlobbing does
// not: character classes, extglobs, negation, and escapes have no equivalent,
// and a leading "-" would be parsed as another option rather than a path.
// Brace lists are expanded before this test rather than rejected by it.
const UNSUPPORTED_GLOB_SYNTAX = /[?[\]{}!|()\\]/;

const isDotnetFormatPath = (pattern: string): boolean =>
	!pattern.startsWith("-") && !UNSUPPORTED_GLOB_SYNTAX.test(pattern);

interface DotnetFormatExcludeScope {
	/** Patterns to hand to `dotnet format --exclude`. */
	excludeArguments: string[];
	/** Patterns dotnet format has no way to express. */
	unsupportedPatterns: string[];
}

// `dotnet format --exclude` takes relative file or folder paths matched with
// Microsoft.Extensions.FileSystemGlobbing against the process working directory.
// We always run it in the scan root, so aislop's root-relative exclude globs
// line up verbatim, and the shared normalization keeps a bare directory entry
// meaning the same thing here as it does to the file-scanning engines. The
// matcher understands literal segments, `*` and `**` and nothing else, so
// anything richer is reported back for the caller to act on: a fixer that
// silently dropped an unmatchable pattern would rewrite excluded code.
export const buildDotnetFormatExcludeScope = (
	excludePatterns: string[] | undefined,
): DotnetFormatExcludeScope => {
	const scope: DotnetFormatExcludeScope = { excludeArguments: [], unsupportedPatterns: [] };
	for (const pattern of normalizeExcludePatterns(excludePatterns ?? [])) {
		const expanded = expandBraceLists(pattern);
		if (expanded.every(isDotnetFormatPath)) {
			scope.excludeArguments.push(...expanded);
		} else {
			scope.unsupportedPatterns.push(pattern);
		}
	}
	return scope;
};

const excludeOption = (scope: DotnetFormatExcludeScope): string[] =>
	scope.excludeArguments.length > 0 ? ["--exclude", ...scope.excludeArguments] : [];

// `dotnet format` says a workspace failed to load in prose, not in its exit code,
// and then skips the pass: the report it leaves behind is empty. This fixed
// spelling is what separates "nothing to fix" from "nothing was checked".
const WORKSPACE_LOAD_FAILURE = "Required references did not load";

// The generic warning covers both unsupported native projects and failed managed project loads.
// Whatever the report holds, the diagnostic pass can distinguish an explicit MSBuild failure from
// a benign warning with a nonzero file total. A partial load can also have a nonzero total, and
// a healthy project's finding must not hide a project that failed to load.
const WORKSPACE_LOAD_WARNING = "Warnings were encountered while loading the workspace";
const MSBUILD_PROJECT_LOAD_FAILURE = "Msbuild failed when processing the file";
const MSBUILD_MESSAGE_SEPARATOR = " with message: ";
const FORMATTED_FILE_COUNT = /Formatted \d+ of (\d+) files\./;

// Roslyn relays every MSBuild log item under the load-failure prefix, warnings included, and the
// relayed line carries neither the MSBuild code nor the severity. A warning therefore can only be
// recognised by the fixed opening of its message. MSB3270 (ResolveAssemblyReferences) is raised
// after the project evaluated, so the project loaded; the files of such a project were checked.
// Any message not listed here is a load failure.
const BENIGN_MSBUILD_WARNING_MESSAGES = [
	"There was a mismatch between the processor architecture of the project being built",
];

const isBenignMsbuildWarning = (line: string): boolean => {
	const separatorIndex = line.indexOf(MSBUILD_MESSAGE_SEPARATOR);
	if (separatorIndex === -1) return false;
	const message = line.slice(separatorIndex + MSBUILD_MESSAGE_SEPARATOR.length).trimStart();
	return BENIGN_MSBUILD_WARNING_MESSAGES.some((warning) => message.startsWith(warning));
};

const assertFilesWereChecked = async (
	context: EngineContext,
	target: string,
	pass: DotnetFormatPass,
	scope: DotnetFormatExcludeScope,
	reportPath: string,
): Promise<void> => {
	const rerun = await runSerializedMsbuildPass(context.rootDirectory, () =>
		runSubprocess(
			"dotnet",
			[...buildDotnetFormatArguments(pass, target, scope, reportPath), "--verbosity", "diagnostic"],
			{ cwd: context.rootDirectory, timeout: 180000 },
		),
	);
	const rerunOutput = [rerun.stdout, rerun.stderr].join("\n");
	const diagnosticLines = rerunOutput
		.split("\n")
		.filter((line) => line.includes(MSBUILD_PROJECT_LOAD_FAILURE));
	const counted = rerunOutput.match(FORMATTED_FILE_COUNT);
	const total = counted === null ? 0 : Number(counted[1]);
	const summary = `total ${total} files, ${diagnosticLines.length} MSBuild diagnostic lines`;
	const loadFailure = diagnosticLines.find((line) => !isBenignMsbuildWarning(line));
	if (loadFailure) {
		throw new Error(
			`dotnet format could not fully load ${target} (${summary}): ${loadFailure.trim()}`,
		);
	}
	if (total === 0) {
		throw new Error(
			`dotnet format loaded ${target} with workspace warnings and checked no files (${WORKSPACE_LOAD_WARNING}; ${summary}); the project may be missing an MSBuild SDK, so nothing was checked`,
		);
	}
};

// Run `dotnet format <subcommand> --verify-no-changes` for one target, returning
// the diagnostics. A run that did not check the target (a workspace that failed
// to load, an exit code other than 0 or 2, or no report) throws, so the engine
// is reported as failed rather than as zero findings. Scoping the check to the
// same excludes the fixer honors keeps a step's before/after counts consistent;
// a pattern dotnet format cannot express is left to filterExcludedDiagnostics,
// which reads nothing but the reported paths.
const checkTarget = async (
	context: EngineContext,
	target: string,
	pass: DotnetFormatPass,
	severity: "warning" | "error",
): Promise<Diagnostic[]> =>
	withReportPath(async (reportPath) => {
		const scope = buildDotnetFormatExcludeScope(context.excludePatterns);
		// `dotnet format <project|solution>` loads it through MSBuildWorkspace even in
		// whitespace mode, so it shares obj/ with the lint passes.
		const result = await runSerializedMsbuildPass(context.rootDirectory, () =>
			runSubprocess("dotnet", buildDotnetFormatArguments(pass, target, scope, reportPath), {
				cwd: context.rootDirectory,
				timeout: 180000,
			}),
		);
		const output = `${result.stdout}
${result.stderr}`;
		if (output.includes(WORKSPACE_LOAD_FAILURE)) {
			throw new Error(
				`dotnet format could not load ${target} (${WORKSPACE_LOAD_FAILURE}); run dotnet restore and build the referenced projects: ${output.trim()}`,
			);
		}
		if (result.exitCode !== 0 && result.exitCode !== 2) {
			throw new Error(
				`dotnet format exited with code ${result.exitCode} for ${target}: ${result.stderr.trim()}`,
			);
		}
		if (!fs.existsSync(reportPath)) {
			throw new Error(`dotnet format wrote no report for ${target}, so nothing was checked`);
		}
		const json = fs.readFileSync(reportPath, "utf-8");
		const findings = parseDotnetFormatReport(json, context.rootDirectory, pass, severity);
		if (output.includes(WORKSPACE_LOAD_WARNING)) {
			await assertFilesWereChecked(context, target, pass, scope, reportPath);
		}
		if (severity === "error" && result.exitCode === 2 && findings.length === 0) {
			throw new Error("dotnet format reported changes but provided no findings");
		}
		return findings;
	});

// `reportPath` present means verify mode; absent means rewrite in place. The `all`
// pass is the plain `dotnet format <target>` command, which runs whitespace, style
// and analyzers in one workspace load.
export const buildDotnetFormatArguments = (
	pass: DotnetFormatPass,
	target: string,
	scope: DotnetFormatExcludeScope,
	reportPath?: string,
): string[] => [
	"format",
	...(pass === "all" ? [] : [pass]),
	target,
	"--no-restore",
	...excludeOption(scope),
	...(reportPath ? ["--verify-no-changes", "--report", reportPath] : []),
];

export const runDotnetFormat = async (context: EngineContext): Promise<Diagnostic[]> => {
	const configured = context.config.format?.csharp.subcommands;
	const severity = isGateSelection(configured) ? "error" : "warning";
	const { targets, coldProjects, overCapProjects } =
		severity === "error" ? findFormatGateTargets(context) : findDotnetTargets(context);
	if (severity === "error" && (coldProjects.length || overCapProjects.length)) {
		const reasons: string[] = [];
		if (coldProjects.length) {
			reasons.push(`${coldProjects.length} project(s) lack restore evidence; run dotnet restore`);
		}
		if (overCapProjects.length) {
			reasons.push(
				`${overCapProjects.length} project(s) exceed the ${MAXIMUM_PROJECT_TARGETS}-project cap; use a root solution that contains only visible projects`,
			);
		}
		throw new Error(`Incomplete dotnet format verification: ${reasons.join(". ")}.`);
	}
	const diagnostics: Diagnostic[] = [];
	const seen = new Set<string>();
	for (const pass of dotnetFormatPassesFor(configured)) {
		for (const target of targets) {
			for (const diagnostic of await checkTarget(context, target, pass, severity)) {
				// A file shared across targets (sln + member projects) is reported once.
				const key = `${diagnostic.filePath}:${diagnostic.line}:${diagnostic.column}:${diagnostic.rule}`;
				if (seen.has(key)) continue;
				seen.add(key);
				diagnostics.push(diagnostic);
			}
		}
	}
	return diagnostics;
};

// Unlike the check pass, this one rewrites files, so it takes the exclude list
// rather than the bare root: excluded projects are dropped from the targets and
// the surviving solution or project pass is scoped with `--exclude`. A pattern
// dotnet format cannot express aborts the run - `aislop fix` must never reformat
// vendored or explicitly excluded code. `runFormattingStep` screens for that
// case first so the user sees the reason instead of a failed step.
export const fixDotnetFormat = async (
	context: Pick<EngineContext, "rootDirectory" | "excludePatterns" | "config">,
): Promise<void> => {
	const { rootDirectory } = context;
	const scope = buildDotnetFormatExcludeScope(context.excludePatterns);
	if (scope.unsupportedPatterns.length > 0) {
		throw new Error(
			`dotnet format cannot be scoped to the configured exclude patterns: ${scope.unsupportedPatterns.join(", ")}`,
		);
	}
	const configured = context.config.format?.csharp.subcommands;
	const { targets } = isGateSelection(configured)
		? findFormatGateTargets(context)
		: findDotnetTargets(context);
	for (const pass of dotnetFormatPassesFor(configured)) {
		for (const target of targets) {
			const result = await runSerializedMsbuildPass(rootDirectory, () =>
				runSubprocess("dotnet", buildDotnetFormatArguments(pass, target, scope), {
					cwd: rootDirectory,
					timeout: 180000,
				}),
			);
			if (result.exitCode !== 0) {
				throw new Error(
					result.stderr || result.stdout || `dotnet format exited with code ${result.exitCode}`,
				);
			}
		}
	}
};
