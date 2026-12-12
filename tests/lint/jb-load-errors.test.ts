import path from "node:path";
import { describe, expect, it } from "vitest";
import type { JbCacheSession } from "../../src/engines/lint/jb-cache.js";
import { findAnalyzerLoadError } from "../../src/engines/lint/jb-load-errors.js";
import { type JbTargetRequest, runJbTarget } from "../../src/engines/lint/jb-target.js";
import type { Diagnostic, EngineContext } from "../../src/engines/types.js";

const fixture = `Inspecting MFTLib.sln
Running MSBuild
[WARN] Roslyn error: could not load analyzer Example.Analyzers
System.Reflection.ReflectionTypeLoadException: Unable to load one or more of the requested types.
   at JetBrains.Util.AssemblyLoading.Load(String path)
Finished with a report
`;

const crashedInspectionStderr = `Analyzer 'JetBrains.ReSharper.Daemon.CSharp.Stages.Analysis.RedundantSpreadElementProblemAnalyzer' threw the following exception: Sequence contains more than one element
  at System.Linq.Enumerable.SingleOrDefault[TSource](IEnumerable\`1 source)
  at JetBrains.ReSharper.Daemon.CSharp.Stages.Analysis.RedundantSpreadElementProblemAnalyzer.<CheckObjectCreationExpression>g__CheckArguments|2_0(ICSharpArgumentList arguments)
--- EXCEPTION #2/2 [LoggerException]
ClassName = JetBrains.Util.LoggerException
`;

const loadFailureStderr = `Roslyn error ProviderInstantiation: Microsoft.CodeAnalysis.CSharp.NetAnalyzers:CSharpAvoidDuplicateAcceleratorsFixer
Could not load file or assembly 'System.Composition.AttributedModel, Version=10.0.0.14'
--- EXCEPTION #1/1 [LoggerException]
ClassName = JetBrains.Util.LoggerException
`;

describe("findAnalyzerLoadError", () => {
	it.each(["Roslyn error", "AssemblyLoading", "ReflectionTypeLoadException"])(
		"finds %s",
		(spelling) => {
			expect(findAnalyzerLoadError(`prefix ${spelling} suffix`)).toBe(spelling);
		},
	);

	it("finds the first spelling in the captured log", () => {
		expect(findAnalyzerLoadError(fixture)).toBe("Roslyn error");
	});

	it("reads standard error too and ignores clean output", () => {
		expect(findAnalyzerLoadError("clean", "ReflectionTypeLoadException: boom")).toBe(
			"ReflectionTypeLoadException",
		);
		expect(findAnalyzerLoadError("Inspecting MFTLib.sln\nFinished", undefined)).toBeNull();
		expect(findAnalyzerLoadError("roslyn error")).toBeNull();
	});
});

it("ignores a crashed built-in inspection that jb wraps in LoggerException", () => {
	expect(findAnalyzerLoadError("", crashedInspectionStderr)).toBeNull();
});

it("still finds a real load failure that also prints LoggerException", () => {
	expect(findAnalyzerLoadError("", loadFailureStderr)).toBe("Roslyn error");
});

describe("runJbTarget analyzer load gate", () => {
	const context = { rootDirectory: path.resolve("repo") } as unknown as EngineContext;
	const request = (includeCsharp: boolean): JbTargetRequest => ({
		jb: "jb",
		settings: null,
		parseOptions: {} as JbTargetRequest["parseOptions"],
		coarseFloor: "SUGGESTION",
		projectScope: undefined,
		includeCsharp,
		includeCpp: !includeCsharp,
		msbuildProperties: [],
		target: path.resolve("repo", "App.csproj"),
		jbIdentity: null,
		csharpInventory: {} as JbTargetRequest["csharpInventory"],
	});
	const analyze = async (_c: EngineContext, _r: JbTargetRequest, _s: JbCacheSession) => ({
		diagnostics: [],
		failures: [],
		stdout: fixture,
		stderr: "",
	});

	it("fails a C# pass closed without a cache", async () => {
		const outcome = await runJbTarget(context, request(true), analyze);
		expect(outcome.failures).toHaveLength(1);
		expect(outcome.failures[0]?.reason).toContain("Roslyn error");
	});

	it("keeps a C# pass whose built-in inspection crashed", async () => {
		const diagnostic: Diagnostic = {
			filePath: "App.cs",
			engine: "lint",
			rule: "jb/CS0168",
			severity: "warning",
			message: "The variable is declared but never used",
			help: "Remove the unused variable",
			line: 4,
			column: 13,
			category: "Warning",
			fixable: false,
		};
		const crashed = async (_c: EngineContext, _r: JbTargetRequest, _s: JbCacheSession) => ({
			diagnostics: [diagnostic],
			failures: [],
			stdout: "",
			stderr: crashedInspectionStderr,
		});
		const outcome = await runJbTarget(context, request(true), crashed);
		expect(outcome.failures).toHaveLength(0);
		expect(outcome.diagnostics).toEqual([diagnostic]);
	});

	it("leaves a C++-only pass alone", async () => {
		const outcome = await runJbTarget(context, request(false), analyze);
		expect(outcome.failures).toHaveLength(0);
	});
});
