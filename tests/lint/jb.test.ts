import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { MAXIMUM_BUILD_FAILURE_DETAIL_LENGTH } from "../../src/engines/lint/build-failure-detail.js";
import { lintEngine } from "../../src/engines/lint/index.js";
import {
	buildJbProjectScope,
	parseJbXml,
	resolveCsharpLintConfig,
	runJbLint,
} from "../../src/engines/lint/jb.js";
import type { EngineContext } from "../../src/engines/types.js";
import { requiredOutputPath } from "../helpers/dotnet-solution-list.js";
import { removeFixtureDirectory } from "../helpers/remove-fixture-directory.js";

const { runSubprocessMock, probeMock } = vi.hoisted(() => ({
	runSubprocessMock: vi.fn(),
	probeMock: vi.fn(() => true),
}));
vi.mock("../../src/engines/lint/vc-targets-probe.js", () => ({
	visualCppTargetsAvailable: probeMock,
}));
vi.mock("../../src/utils/subprocess.js", async (importOriginal) => {
	const original = await importOriginal<typeof import("../../src/utils/subprocess.js")>();
	const { withDotnetSolutionList } = await import("../helpers/dotnet-solution-list.js");
	return { ...original, runSubprocess: withDotnetSolutionList(runSubprocessMock) };
});

const fixture = (): string =>
	fs.readFileSync(path.join(__dirname, "../fixtures/dotnet/jb-output.xml"), "utf-8");

const opts = (
	over: Partial<{
		excludeTypes: Set<string>;
		severityFloor: "ERROR" | "WARNING" | "SUGGESTION" | "HINT";
	}> = {},
) => ({
	csharp: {
		excludeTypes: over.excludeTypes ?? new Set<string>(),
		severityFloor: over.severityFloor ?? ("WARNING" as const),
	},
	cpp: {
		excludeTypes: new Set<string>(),
		severityFloor: "WARNING" as const,
	},
});

describe("parseJbXml", () => {
	it("maps issues to aislop Diagnostic[] with jb/<TypeId> rules", () => {
		const diags = parseJbXml(fixture(), "/repo", opts());
		const redundant = diags.find((d) => d.rule === "jb/RedundantUsingDirective");
		expect(redundant).toBeDefined();
		expect(redundant?.engine).toBe("lint");
		expect(redundant?.category).toBe("C# Lint");
		expect(redundant?.severity).toBe("warning");
		expect(redundant?.line).toBe(3);
		expect(redundant?.fixable).toBe(false);
	});

	it("normalizes backslash file paths to forward slashes", () => {
		const diags = parseJbXml(fixture(), "/repo", opts());
		expect(diags[0].filePath).toBe("src/App/Service.cs");
	});

	it("drops issues below the severity floor (WARNING floor hides SUGGESTION/HINT)", () => {
		const diags = parseJbXml(fixture(), "/repo", opts());
		expect(diags.some((d) => d.rule === "jb/ConvertToConstant.Local")).toBe(false);
		expect(diags.some((d) => d.rule === "jb/RedundantToStringCall")).toBe(false);
	});

	it("includes SUGGESTION when the floor is lowered, mapped to info severity", () => {
		const diags = parseJbXml(fixture(), "/repo", opts({ severityFloor: "SUGGESTION" }));
		const suggestion = diags.find((d) => d.rule === "jb/ConvertToConstant.Local");
		expect(suggestion).toBeDefined();
		expect(suggestion?.severity).toBe("info");
	});

	it("excludes denylisted inspection types", () => {
		const diags = parseJbXml(
			fixture(),
			"/repo",
			opts({ excludeTypes: new Set(["InconsistentNaming"]) }),
		);
		expect(diags.some((d) => d.rule === "jb/InconsistentNaming")).toBe(false);
	});

	it("returns [] on malformed XML", () => {
		expect(parseJbXml("<not-xml", "/repo", opts())).toEqual([]);
	});

	it("labels C# TypeIds as C# Lint and Cpp TypeIds as C++ Lint", () => {
		const xml = `
<IssueTypes>
  <IssueType Id="CS0168" Severity="WARNING" />
  <IssueType Id="CppCStyleCast" Severity="WARNING" />
</IssueTypes>
<Issues>
  <Issue TypeId="CS0168" File="src/Foo.cs" Line="10" Message="unused var" />
  <Issue TypeId="CppCStyleCast" File="src/Foo.cpp" Line="20" Message="c-style cast" />
</Issues>`;
		const diags = parseJbXml(xml, "/repo", opts());
		const cs = diags.find((d) => d.rule === "jb/CS0168");
		const cpp = diags.find((d) => d.rule === "jb/CppCStyleCast");
		expect(cs).toBeDefined();
		expect(cs?.category).toBe("C# Lint");
		expect(cpp).toBeDefined();
		expect(cpp?.category).toBe("C++ Lint");
	});
});

describe("buildJbProjectScope", () => {
	it("joins both non-empty project scopes with a semicolon", () => {
		expect(buildJbProjectScope("A;B", "N")).toBe("A;B;N");
	});

	it("returns the cpp scope when csharp is undefined", () => {
		expect(buildJbProjectScope(undefined, "N")).toBe("N");
	});

	it("returns undefined when both are undefined", () => {
		expect(buildJbProjectScope(undefined, undefined)).toBeUndefined();
	});
});

const ctx = (rootDirectory: string): EngineContext => ({
	rootDirectory,
	languages: ["csharp"],
	frameworks: [],
	installedTools: { jb: true },
	config: {
		quality: { maxFunctionLoc: 80, maxFileLoc: 400, maxNesting: 5, maxParams: 6 },
		security: { audit: false, auditTimeout: 0 },
		lint: { typecheck: false, expoDoctor: false },
	},
});

describe("runJbLint gating", () => {
	it("returns no findings or failures when there is no .sln/.csproj target", async () => {
		expect(
			await runJbLint(ctx("/nonexistent-xyz"), { includeCsharp: true, includeCpp: false }),
		).toMatchObject({ diagnostics: [], failures: [] });
	});
});

describe("runJbLint restore-evidence gating", () => {
	let tmpDir: string;

	beforeEach(() => {
		tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "aislop-jb-gate-"));
		fs.writeFileSync(path.join(tmpDir, "Cold.csproj"), "");
	});

	afterEach(async () => {
		await removeFixtureDirectory(tmpDir);
	});

	it("emits the skip notice instead of inspecting a cold project", async () => {
		const { diagnostics: diags, failures } = await runJbLint(ctx(tmpDir), {
			includeCsharp: true,
			includeCpp: false,
		});
		expect(failures).toEqual([]);
		expect(diags).toHaveLength(1);
		expect(diags[0].rule).toBe("dotnet/projects-skipped");
		expect(diags[0].severity).toBe("info");
	});

	it("stays silent about C# projects when only C++ inspection was requested", async () => {
		const { diagnostics: diags, failures } = await runJbLint(ctx(tmpDir), {
			includeCsharp: false,
			includeCpp: true,
		});
		expect(failures).toEqual([]);
		expect(diags).toEqual([]);
	});
});

describe("resolveCsharpLintConfig", () => {
	it("falls back to safe defaults when config.lint.csharp is absent", () => {
		const cfg = resolveCsharpLintConfig(ctx("/x"));
		expect(cfg).toEqual({
			projectEvaluation: false,
			jb: true,
			roslynator: true,
			jbSeverityFloor: "WARNING",
			jbExcludeTypes: ["InconsistentNaming"],
			msbuildProperties: [],
		});
	});
});

const ctxTools = (installedTools: Record<string, boolean>): EngineContext => ({
	...ctx("/nonexistent-csharp"),
	installedTools,
});

describe("lintEngine C# selection", () => {
	it("skips C# entirely when neither jb nor roslynator is installed", async () => {
		const result = await lintEngine.run(ctxTools({ jb: false, roslynator: false }));
		expect(result.skipped).toBe(true);
	});

	it("does not crash and yields [] when jb is installed but no target exists", async () => {
		const result = await lintEngine.run(ctxTools({ jb: true, roslynator: false }));
		expect(result.diagnostics).toEqual([]);
	});

	it("respects config.lint.csharp.jb=false (no jb pass attempted)", async () => {
		const base = ctxTools({ jb: true, roslynator: true });
		const result = await lintEngine.run({
			...base,
			config: {
				...base.config,
				lint: {
					...base.config.lint,
					csharp: { jb: false, roslynator: false, jbSeverityFloor: "WARNING", jbExcludeTypes: [] },
				},
			},
		});
		expect(result.skipped).toBe(true); // both passes disabled -> no promises -> skipped
	});
});

describe("runJbLint target failures", () => {
	let root: string;
	beforeEach(() => {
		runSubprocessMock.mockReset();
		root = fs.mkdtempSync(path.join(os.tmpdir(), "aislop-jb-failure-"));
		fs.writeFileSync(path.join(root, "App.sln"), "");
	});
	afterEach(() => removeFixtureDirectory(root));

	it.each([
		"missing",
		"incomplete",
		"unreadable",
		"throw",
		"timeout",
		"setup-error",
		"cleanup-error",
	])("records C# %s failure", async (mode) => {
		const originalMkdtempSync = fs.mkdtempSync;
		const originalRmSync = fs.rmSync;
		let errorSpy: ReturnType<typeof vi.spyOn> | undefined;

		if (mode === "setup-error") {
			vi.spyOn(fs, "mkdtempSync").mockImplementation((prefix) => {
				if (typeof prefix === "string" && prefix.includes("aislop-jb-")) {
					throw new Error("ENOSPC: no space left on device, mkdtemp");
				}
				return originalMkdtempSync(prefix);
			});
		}
		if (mode === "cleanup-error") {
			errorSpy = vi.spyOn(console, "error").mockImplementation(() => {});
			vi.spyOn(fs, "rmSync").mockImplementation((targetPath, options) => {
				if (typeof targetPath === "string" && targetPath.includes("aislop-jb-")) {
					throw new Error("EPERM: operation not permitted, rm");
				}
				return originalRmSync(targetPath, options);
			});
		}

		try {
			runSubprocessMock.mockImplementation(async (_command: string, arguments_: string[]) => {
				if (mode === "throw" || mode === "cleanup-error") throw new Error("jb crashed");
				if (mode === "timeout") throw new Error("Command timed out after 600000ms: jb");
				const output = arguments_.find((value) => value.startsWith("--output="));
				if (!output) throw new Error("missing output argument");
				const report = output.slice("--output=".length);
				if (mode === "unreadable") fs.mkdirSync(report);
				if (mode === "incomplete") fs.writeFileSync(report, "<Report><IssueTypes />");
				return { stdout: "", stderr: "", exitCode: 0 };
			});
			expect(await runJbLint(ctx(root), { includeCsharp: true, includeCpp: false })).toMatchObject({
				diagnostics: [],
				failures: [
					expect.objectContaining({
						tool: "jb inspectcode",
						target: "App.sln",
						reason: expect.any(String),
					}),
				],
			});
			if (mode === "cleanup-error") {
				expect(errorSpy).toHaveBeenCalledWith(
					expect.stringContaining("failed to clean up cache directory"),
				);
			}
		} finally {
			vi.restoreAllMocks();
		}
	});

	it("leads a missing-report failure with jb's build error line, after its warnings", async () => {
		const buildError =
			'[MsBuild] C:\\VS\\MSBuild\\Microsoft\\VC\\v170\\Microsoft.CppCommon.targets (643,5)->(643,5)  MSB4018: The "CL" task failed unexpectedly.';
		const stderr = [
			"Warning: Target framework mismatching: unable to reference project Native (Windows,Version=v10.0.28000) from Managed (net10.0)",
			`Warning: The build imports are missing or incomplete for App (${"x".repeat(400)})`,
			buildError,
			"System.IndexOutOfRangeException: Index was outside the bounds of the array.",
			...Array.from({ length: 40 }, (_, index) => `   at Frame${index}.Execute()`),
		].join("\r\n");
		runSubprocessMock.mockResolvedValue({ stdout: "Configuration: Debug", stderr, exitCode: 4 });
		const { failures } = await runJbLint(ctx(root), { includeCsharp: true, includeCpp: false });
		expect(failures).toHaveLength(1);
		expect(failures[0].reason).toMatch(/^no report written \(exit code 4\): errors: \[MsBuild\]/);
		expect(failures[0].reason).toContain(buildError);
		expect(failures[0].reason).toContain("Frame39.Execute()");
		expect(failures[0].reason.length).toBeLessThanOrEqual(
			"no report written (exit code 4): ".length + MAXIMUM_BUILD_FAILURE_DETAIL_LENGTH,
		);
	});

	it("keeps C++-only failure policy unchanged", async () => {
		runSubprocessMock.mockRejectedValue(new Error("jb crashed"));
		expect(await runJbLint(ctx(root), { includeCsharp: false, includeCpp: true })).toMatchObject({
			diagnostics: [],
			failures: [],
		});
	});

	it("accepts complete reports at a nonzero diagnostic exit code", async () => {
		runSubprocessMock.mockImplementation(async (_command: string, arguments_: string[]) => {
			const output = arguments_.find((value) => value.startsWith("--output="));
			if (!output) throw new Error("missing output argument");
			fs.writeFileSync(
				output.slice("--output=".length),
				'<Report><Issues><Project Name="App" /></Issues></Report>',
			);
			return { stdout: "", stderr: "", exitCode: 1 };
		});
		expect(await runJbLint(ctx(root), { includeCsharp: true, includeCpp: false })).toMatchObject({
			diagnostics: [],
			failures: [],
		});
	});
});

describe("runJbLint inspectcode CLI options", () => {
	let tmpDir: string;

	beforeEach(() => {
		tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "aislop-jb-args-"));
		fs.writeFileSync(path.join(tmpDir, "App.sln"), "");
		runSubprocessMock.mockReset();
		runSubprocessMock.mockImplementation(async (_bin: string, args: string[]) => {
			const outputArg = args.find((a) => a.startsWith("--output="));
			if (outputArg) {
				const outputPath = outputArg.slice("--output=".length);
				fs.writeFileSync(
					outputPath,
					'<Report ToolsVersion="2026.1"><Issues><Project Name="App" /></Issues></Report>',
				);
			}
			return { exitCode: 0, stdout: "", stderr: "" };
		});
	});

	afterEach(async () => {
		await removeFixtureDirectory(tmpDir);
	});

	it("passes --swea and omits --no-build when analyzing C#", async () => {
		await runJbLint(ctx(tmpDir), { includeCsharp: true, includeCpp: false });
		expect(runSubprocessMock).toHaveBeenCalledTimes(1);
		const args = runSubprocessMock.mock.calls[0][1] as string[];
		expect(args).toContain("--swea");
		expect(args).not.toContain("--no-build");
	});

	it("passes --swea and omits --no-build when analyzing mixed C# and C++", async () => {
		await runJbLint(ctx(tmpDir), { includeCsharp: true, includeCpp: true });
		expect(runSubprocessMock).toHaveBeenCalledTimes(1);
		const args = runSubprocessMock.mock.calls[0][1] as string[];
		expect(args).toContain("--swea");
		expect(args).not.toContain("--no-build");
	});

	it("passes --no-build and omits --swea when analyzing only C++", async () => {
		await runJbLint(ctx(tmpDir), { includeCsharp: false, includeCpp: true });
		expect(runSubprocessMock).toHaveBeenCalledTimes(1);
		const args = runSubprocessMock.mock.calls[0][1] as string[];
		expect(args).toContain("--no-build");
		expect(args).not.toContain("--swea");
	});
});

describe("runJbLint time limit", () => {
	let tmpDir: string;

	const withJbTimeout = (jbTimeout: number | undefined): EngineContext => {
		const base = ctx(tmpDir);
		return { ...base, config: { ...base.config, lint: { ...base.config.lint, jbTimeout } } };
	};

	beforeEach(() => {
		tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "aislop-jb-timeout-"));
		fs.writeFileSync(path.join(tmpDir, "App.sln"), "");
		runSubprocessMock.mockReset();
		runSubprocessMock.mockImplementation(async (_bin: string, args: string[]) => {
			const outputArg = args.find((a) => a.startsWith("--output="));
			if (outputArg) {
				fs.writeFileSync(
					outputArg.slice("--output=".length),
					'<Report ToolsVersion="2026.1"><Issues><Project Name="App" /></Issues></Report>',
				);
			}
			return { exitCode: 0, stdout: "", stderr: "" };
		});
	});

	afterEach(async () => {
		await removeFixtureDirectory(tmpDir);
	});

	it.each([
		["csharp", { includeCsharp: true, includeCpp: false }],
		["cpp", { includeCsharp: false, includeCpp: true }],
	])("passes the configured lint.jbTimeout to the %s jb pass", async (_name, selection) => {
		await runJbLint(withJbTimeout(1_800_000), selection);
		expect(runSubprocessMock).toHaveBeenCalledTimes(1);
		expect(runSubprocessMock.mock.calls[0][2]).toMatchObject({ timeout: 1_800_000 });
	});

	it("defaults the jb time limit to ten minutes when lint.jbTimeout is unset", async () => {
		await runJbLint(withJbTimeout(undefined), { includeCsharp: true, includeCpp: false });
		expect(runSubprocessMock.mock.calls[0][2]).toMatchObject({ timeout: 600000 });
	});
});

describe("runJbLint .vcxproj skip", () => {
	let tmpDir: string;
	const solution = [
		'Project("{FAE04EC0-301F-11D3-BF4B-00C04F79EFBC}") = "App", "App.csproj", "{11111111-1111-1111-1111-111111111111}"',
		"EndProject",
		'Project("{8BC9CEB8-8B4A-11D0-8D11-00A0C91BC942}") = "Native", "Native.vcxproj", "{22222222-2222-2222-2222-222222222222}"',
		"EndProject",
		"",
	].join("\n");

	beforeEach(() => {
		tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "aislop-jb-vcx-"));
		fs.writeFileSync(path.join(tmpDir, "App.sln"), solution);
		fs.writeFileSync(path.join(tmpDir, "App.csproj"), "");
		runSubprocessMock.mockReset();
		runSubprocessMock.mockImplementation(async (_bin: string, args: string[]) => {
			const outputArg = args.find((a) => a.startsWith("--output="));
			if (outputArg) {
				fs.writeFileSync(
					outputArg.slice("--output=".length),
					'<Report ToolsVersion="2026.1"><Issues /></Report>',
				);
			}
			return { exitCode: 0, stdout: "Inspecting App.csproj", stderr: "" };
		});
	});
	afterEach(async () => {
		probeMock.mockReturnValue(true);
		await removeFixtureDirectory(tmpDir);
	});

	it("runs jb on a filtered solution and reports the skipped project when targets are missing", async () => {
		probeMock.mockReturnValue(false);
		const result = await runJbLint(ctx(tmpDir), { includeCsharp: true, includeCpp: false });
		const target = runSubprocessMock.mock.calls[0][1][1] as string;
		expect(path.basename(target)).not.toBe("App.sln");
		expect(fs.existsSync(target)).toBe(false);
		expect(result.failures).toEqual([]);
		expect(result.diagnostics.map((d) => d.rule)).toContain("jb/vcxproj-skipped");
	});

	it("runs jb on the original solution when the targets are present", async () => {
		probeMock.mockReturnValue(true);
		await runJbLint(ctx(tmpDir), { includeCsharp: true, includeCpp: false });
		expect(path.basename(runSubprocessMock.mock.calls[0][1][1] as string)).toBe("App.sln");
	});
});

describe("requiredOutputPath", () => {
	it("extracts --output=<path> and --output <path> and throws when absent", () => {
		expect(requiredOutputPath(["inspectcode", "--output=/tmp/report.xml"])).toBe("/tmp/report.xml");
		expect(requiredOutputPath(["analyze", "--output", "/tmp/report.xml"])).toBe("/tmp/report.xml");
		expect(() => requiredOutputPath(["inspectcode", "--version"])).toThrow(/--output/);
	});
});
