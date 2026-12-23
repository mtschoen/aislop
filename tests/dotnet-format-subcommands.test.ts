import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { DotnetFormatSubcommand } from "../src/config/schema.js";
import { MAXIMUM_PROJECT_TARGETS } from "../src/engines/dotnet-targets.js";
import {
	buildDotnetFormatArguments,
	buildDotnetFormatExcludeScope,
	fixDotnetFormat,
	parseDotnetFormatReport,
	runDotnetFormat,
} from "../src/engines/format/dotnet-format.js";
import { orderedDotnetFormatSubcommands } from "../src/engines/format/dotnet-format-subcommands.js";
import type { EngineContext } from "../src/engines/types.js";
import { removeFixtureDirectory } from "./helpers/remove-fixture-directory.js";

const { runSubprocessMock } = vi.hoisted(() => ({ runSubprocessMock: vi.fn() }));
vi.mock("../src/utils/subprocess.js", async (importOriginal) => {
	const original = await importOriginal<typeof import("../src/utils/subprocess.js")>();
	return { ...original, runSubprocess: runSubprocessMock };
});

const ROOT = path.join(path.sep, "repo");

// The shape `dotnet format style --report` writes: one entry per diagnostic, with
// the severity and id folded into FormatDescription.
const styleEntry = (
	relPath: string,
	diagnosticId: string,
	line: number,
	column: number,
	message: string,
): unknown => ({
	FileName: path.basename(relPath),
	FilePath: path.join(ROOT, relPath),
	FileChanges: [
		{
			LineNumber: line,
			CharNumber: column,
			DiagnosticId: diagnosticId,
			FormatDescription: `warning ${diagnosticId}: ${message}`,
		},
	],
});

describe("parseDotnetFormatReport for style and analyzers", () => {
	it("reports one finding per diagnostic with file, position, id and message", () => {
		const json = JSON.stringify([
			styleEntry("src/A.cs", "IDE0049", 7, 9, "Name can be simplified"),
			styleEntry("src/A.cs", "IDE0003", 7, 19, "Name can be simplified"),
		]);

		const diagnostics = parseDotnetFormatReport(json, ROOT, "style");

		expect(diagnostics.map((diagnostic) => diagnostic.rule)).toEqual([
			"csharp-formatting/IDE0049",
			"csharp-formatting/IDE0003",
		]);
		expect(diagnostics[1]).toMatchObject({
			filePath: "src/A.cs",
			engine: "format",
			severity: "warning",
			message: "Name can be simplified",
			line: 7,
			column: 19,
			category: "Format",
			fixable: false,
		});
	});

	it("collapses whitespace changes per file but keeps style changes apart", () => {
		const changes = [
			{ LineNumber: 1, CharNumber: 1, DiagnosticId: "ENDOFLINE", FormatDescription: "Fix." },
			{ LineNumber: 2, CharNumber: 1, DiagnosticId: "ENDOFLINE", FormatDescription: "Fix." },
		];
		const json = JSON.stringify([
			{ FileName: "A.cs", FilePath: path.join(ROOT, "A.cs"), FileChanges: changes },
		]);

		expect(parseDotnetFormatReport(json, ROOT, "whitespace")).toHaveLength(1);
		expect(parseDotnetFormatReport(json, ROOT, "analyzers")).toHaveLength(2);
	});

	it("splits a combined plain-command report into per-file whitespace and per-diagnostic findings", () => {
		const whitespace = {
			FileName: "A.cs",
			FilePath: path.join(ROOT, "A.cs"),
			FileChanges: [
				{ LineNumber: 8, CharNumber: 1, DiagnosticId: "WHITESPACE", FormatDescription: "Fix." },
				{ LineNumber: 9, CharNumber: 1, DiagnosticId: "ENDOFLINE", FormatDescription: "Fix." },
			],
		};
		const json = JSON.stringify([
			whitespace,
			styleEntry("A.cs", "IDE0049", 13, 9, "Name can be simplified"),
			styleEntry("A.cs", "CA1822", 14, 1, "Mark members as static"),
		]);

		const diagnostics = parseDotnetFormatReport(json, ROOT, "all", "error");

		expect(diagnostics.map((diagnostic) => diagnostic.rule)).toEqual([
			"csharp-formatting",
			"csharp-formatting/IDE0049",
			"csharp-formatting/CA1822",
		]);
		expect(diagnostics.every((diagnostic) => diagnostic.severity === "error")).toBe(true);
		expect(diagnostics.map((diagnostic) => diagnostic.fixable)).toEqual([true, false, false]);
	});

	it("drops an identical diagnostic reported under two project entries", () => {
		const entry = styleEntry("A.cs", "IDE0003", 3, 5, "Name can be simplified");
		expect(parseDotnetFormatReport(JSON.stringify([entry, entry]), ROOT, "style")).toHaveLength(1);
	});

	it("keeps the whole description when it does not carry the id prefix", () => {
		const json = JSON.stringify([
			{
				FileName: "A.cs",
				FilePath: path.join(ROOT, "A.cs"),
				FileChanges: [{ DiagnosticId: "X1", FormatDescription: "plain text" }],
			},
		]);

		expect(parseDotnetFormatReport(json, ROOT, "style")[0].message).toBe("plain text");
	});

	it("returns nothing for empty or invalid output", () => {
		expect(parseDotnetFormatReport("", ROOT, "style")).toEqual([]);
		expect(parseDotnetFormatReport("not json", ROOT, "analyzers")).toEqual([]);
	});
});

describe("buildDotnetFormatArguments", () => {
	const scope = buildDotnetFormatExcludeScope(["Vendor"]);

	it("builds the verify command for each subcommand", () => {
		for (const subcommand of ["whitespace", "style", "analyzers"] as const) {
			expect(buildDotnetFormatArguments(subcommand, "App.sln", scope, "report.json")).toEqual([
				"format",
				subcommand,
				"App.sln",
				"--no-restore",
				"--exclude",
				"Vendor",
				"Vendor/**",
				"--verify-no-changes",
				"--report",
				"report.json",
			]);
		}
	});

	it("builds the plain command, with no subcommand, for the all pass", () => {
		expect(buildDotnetFormatArguments("all", "App.sln", scope, "report.json")).toEqual([
			"format",
			"App.sln",
			"--no-restore",
			"--exclude",
			"Vendor",
			"Vendor/**",
			"--verify-no-changes",
			"--report",
			"report.json",
		]);
	});

	it("builds the rewrite command without verify or report options", () => {
		expect(
			buildDotnetFormatArguments("style", "App.csproj", buildDotnetFormatExcludeScope([])),
		).toEqual(["format", "style", "App.csproj", "--no-restore"]);
	});
});

describe("orderedDotnetFormatSubcommands", () => {
	it("defaults to whitespace only", () => {
		expect(orderedDotnetFormatSubcommands(undefined)).toEqual(["whitespace"]);
	});

	it("runs in canonical order and drops duplicates", () => {
		expect(orderedDotnetFormatSubcommands(["analyzers", "whitespace", "analyzers"])).toEqual([
			"whitespace",
			"analyzers",
		]);
	});
});

describe("dotnet format subcommand selection", () => {
	let tmpDir: string;

	const contextFor = (subcommands?: DotnetFormatSubcommand[]): EngineContext => ({
		rootDirectory: tmpDir,
		languages: ["csharp"],
		frameworks: [],
		installedTools: { dotnet: true },
		config: {
			quality: { maxFunctionLoc: 80, maxFileLoc: 400, maxNesting: 5, maxParams: 6 },
			security: { audit: false, auditTimeout: 0 },
			lint: { typecheck: false, expoDoctor: false },
			...(subcommands ? { format: { csharp: { subcommands } } } : {}),
		},
	});

	// The subcommand each invocation named, or "all" for the plain `dotnet format <target>`.
	const passOf = (argv: string[]): string =>
		["whitespace", "style", "analyzers"].includes(argv[1]) ? argv[1] : "all";
	const subcommandsRun = (): string[] =>
		runSubprocessMock.mock.calls.map((call) => passOf(call[1] as string[]));

	// Stands in for dotnet format: writes the report each subcommand would produce.
	const fakeDotnetFormat = (reports: Partial<Record<string, unknown[]>>) => {
		runSubprocessMock.mockImplementation(async (_command: string, argv: string[]) => {
			const reportIndex = argv.indexOf("--report");
			if (reportIndex !== -1) {
				const entries = reports[passOf(argv)] ?? [];
				fs.writeFileSync(
					argv[reportIndex + 1],
					JSON.stringify(
						entries.map((entry) => ({
							...(entry as object),
							FilePath: path.join(tmpDir, (entry as { FileName: string }).FileName),
						})),
					),
				);
			}
			return { exitCode: 2, stdout: "", stderr: "" };
		});
	};

	beforeEach(() => {
		runSubprocessMock.mockReset();
		tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "aislop-format-subcommands-"));
		fs.mkdirSync(path.join(tmpDir, "obj"));
		fs.writeFileSync(path.join(tmpDir, "App.csproj"), "");
		fs.writeFileSync(path.join(tmpDir, "obj", "project.assets.json"), "{}");
	});

	afterEach(async () => {
		await removeFixtureDirectory(tmpDir);
	});

	it("runs only whitespace when the option is absent", async () => {
		fakeDotnetFormat({});

		await runDotnetFormat(contextFor());

		expect(subcommandsRun()).toEqual(["whitespace"]);
	});

	it("runs only whitespace when the option is the default list", async () => {
		fakeDotnetFormat({});

		await runDotnetFormat(contextFor(["whitespace"]));

		expect(subcommandsRun()).toEqual(["whitespace"]);
	});

	it("runs a partial selection as one invocation per subcommand and merges their findings", async () => {
		fakeDotnetFormat({
			whitespace: [{ FileName: "A.cs", FileChanges: [{ DiagnosticId: "WHITESPACE" }] }],
			style: [
				{
					FileName: "A.cs",
					FileChanges: [
						{
							LineNumber: 7,
							CharNumber: 9,
							DiagnosticId: "IDE0049",
							FormatDescription: "warning IDE0049: Name can be simplified",
						},
					],
				},
			],
		});

		const diagnostics = await runDotnetFormat(contextFor(["style", "whitespace"]));

		expect(subcommandsRun()).toEqual(["whitespace", "style"]);
		expect(diagnostics.map((diagnostic) => diagnostic.rule)).toEqual([
			"csharp-formatting",
			"csharp-formatting/IDE0049",
		]);
	});

	it("runs all three subcommands as one plain dotnet format invocation", async () => {
		fakeDotnetFormat({
			all: [
				{
					FileName: "A.cs",
					FileChanges: [
						{
							LineNumber: 8,
							CharNumber: 1,
							DiagnosticId: "WHITESPACE",
							FormatDescription: "Fix whitespace.",
						},
					],
				},
				{
					FileName: "A.cs",
					FileChanges: [
						{
							LineNumber: 13,
							CharNumber: 26,
							DiagnosticId: "IDE0003",
							FormatDescription: "warning IDE0003: Name can be simplified",
						},
					],
				},
			],
		});

		const diagnostics = await runDotnetFormat(contextFor(["analyzers", "style", "whitespace"]));

		expect(runSubprocessMock).toHaveBeenCalledTimes(1);
		expect(runSubprocessMock.mock.calls[0][1].slice(0, 2)).toEqual([
			"format",
			path.join(tmpDir, "App.csproj"),
		]);
		expect(diagnostics.map((diagnostic) => [diagnostic.rule, diagnostic.severity])).toEqual([
			["csharp-formatting", "error"],
			["csharp-formatting/IDE0003", "error"],
		]);
	});

	it("reports whitespace findings as warnings when style and analyzers are not selected", async () => {
		fakeDotnetFormat({
			whitespace: [{ FileName: "A.cs", FileChanges: [{ DiagnosticId: "WHITESPACE" }] }],
		});

		const diagnostics = await runDotnetFormat(contextFor(["whitespace"]));

		expect(diagnostics.map((diagnostic) => diagnostic.severity)).toEqual(["warning"]);
	});

	it("reports opted-in findings as errors so they fail aislop ci", async () => {
		fakeDotnetFormat({
			style: [
				{
					FileName: "A.cs",
					FileChanges: [
						{
							LineNumber: 1,
							CharNumber: 1,
							DiagnosticId: "IDE0003",
							FormatDescription: "warning IDE0003: Name can be simplified",
						},
					],
				},
			],
		});

		const diagnostics = await runDotnetFormat(contextFor(["style"]));

		expect(diagnostics.map((diagnostic) => diagnostic.severity)).toEqual(["error"]);
	});

	it("rewrites all three subcommands with one plain dotnet format command", async () => {
		runSubprocessMock.mockResolvedValue({ exitCode: 0, stdout: "", stderr: "" });

		await fixDotnetFormat(contextFor(["whitespace", "style", "analyzers"]));

		expect(runSubprocessMock).toHaveBeenCalledTimes(1);
		expect(runSubprocessMock.mock.calls[0][1]).toEqual([
			"format",
			path.join(tmpDir, "App.csproj"),
			"--no-restore",
		]);
	});

	it("rewrites with each listed subcommand in canonical order", async () => {
		runSubprocessMock.mockResolvedValue({ exitCode: 0, stdout: "", stderr: "" });

		await fixDotnetFormat(contextFor(["analyzers", "style"]));

		expect(subcommandsRun()).toEqual(["style", "analyzers"]);
		for (const call of runSubprocessMock.mock.calls) {
			expect(call[1]).not.toContain("--verify-no-changes");
		}
	});

	it("surfaces a failed rewrite from an opted-in subcommand", async () => {
		runSubprocessMock.mockResolvedValue({ exitCode: 1, stdout: "", stderr: "style failed" });

		await expect(fixDotnetFormat(contextFor(["style"]))).rejects.toThrow("style failed");
	});

	it.each([
		[155, "[]", "exited with code 155"],
		[0, undefined, "wrote no report"],
		[0, "not JSON", "Invalid dotnet format report"],
		[0, "{}", "Invalid dotnet format report"],
		[2, '[{"FileName":"A.cs"}]', "Invalid dotnet format report"],
		[2, "[]", "no findings"],
	] as const)(
		"rejects an unsuccessful verification (exit %s, report %s)",
		async (exitCode, report, message) => {
			runSubprocessMock.mockImplementation(async (_command: string, argv: string[]) => {
				if (report !== undefined) fs.writeFileSync(argv[argv.indexOf("--report") + 1], report);
				return { exitCode, stderr: "", stdout: "" };
			});
			await expect(runDotnetFormat(contextFor(["style"]))).rejects.toThrow(message);
		},
	);

	it("surfaces subprocess exceptions for the gate and the default pass alike", async () => {
		runSubprocessMock.mockRejectedValue(new Error("dotnet format timed out"));
		await expect(runDotnetFormat(contextFor(["style"]))).rejects.toThrow("timed out");
		await expect(runDotnetFormat(contextFor())).rejects.toThrow("timed out");
	});

	it.each([
		[false, 1, /Incomplete dotnet format verification:.*dotnet restore/],
		[true, MAXIMUM_PROJECT_TARGETS + 1, /Incomplete dotnet format verification:.*project cap/],
	] as const)(
		"rejects incomplete fallback verification (restored: %s, projects: %s)",
		async (restored, count, message) => {
			const members = ['<Project Path="Vendor.csproj"/>'];
			fs.writeFileSync(path.join(tmpDir, "Vendor.csproj"), "");
			for (let index = 0; index < count; index++) {
				const directory = `Member${index}`;
				members.push(`<Project Path="${directory}/App.csproj"/>`);
				fs.mkdirSync(path.join(tmpDir, directory, "obj"), { recursive: true });
				fs.writeFileSync(path.join(tmpDir, directory, "App.csproj"), "");
				if (restored)
					fs.writeFileSync(path.join(tmpDir, directory, "obj", "project.assets.json"), "{}");
			}
			fs.writeFileSync(path.join(tmpDir, "Gate.slnx"), `<Solution>${members.join("")}</Solution>`);
			runSubprocessMock.mockImplementation(async (_command: string, argv: string[]) => {
				fs.writeFileSync(argv[argv.indexOf("--report") + 1], "[]");
				return { exitCode: 0, stderr: "", stdout: "" };
			});
			await expect(
				runDotnetFormat({ ...contextFor(["style"]), excludePatterns: ["Vendor.csproj"] }),
			).rejects.toThrow(message);
		},
	);

	it("limits the per-project fallback to visible members when the solution declares an excluded project", async () => {
		fs.writeFileSync(
			path.join(tmpDir, "Gate.slnx"),
			'<Solution><Project Path="App.csproj"/><Project Path="Vendor.csproj"/></Solution>',
		);
		for (const project of ["Vendor.csproj", "Outside.csproj"])
			fs.writeFileSync(path.join(tmpDir, project), "");
		runSubprocessMock.mockResolvedValue({ exitCode: 0 });
		await fixDotnetFormat({ ...contextFor(["style"]), excludePatterns: ["Vendor.csproj"] });
		expect(runSubprocessMock.mock.calls.map((call) => call[1][2])).toEqual([
			path.join(tmpDir, "App.csproj"),
		]);
	});
});
