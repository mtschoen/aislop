import path from "node:path";
import { describe, expect, it } from "vitest";
import type { JbCacheSession } from "../../src/engines/lint/jb-cache.js";
import { findAnalyzerLoadError } from "../../src/engines/lint/jb-load-errors.js";
import { type JbTargetRequest, runJbTarget } from "../../src/engines/lint/jb-target.js";
import type { EngineContext } from "../../src/engines/types.js";

const fixture = `Inspecting MFTLib.sln
Running MSBuild
[WARN] Roslyn error: could not load analyzer Example.Analyzers
System.Reflection.ReflectionTypeLoadException: Unable to load one or more of the requested types.
   at JetBrains.Util.AssemblyLoading.Load(String path)
Finished with a report
`;

describe("findAnalyzerLoadError", () => {
	it.each(["Roslyn error", "AssemblyLoading", "ReflectionTypeLoadException", "LoggerException"])(
		"finds %s",
		(spelling) => {
			expect(findAnalyzerLoadError(`prefix ${spelling} suffix`)).toBe(spelling);
		},
	);

	it("finds the first spelling in the captured log", () => {
		expect(findAnalyzerLoadError(fixture)).toBe("Roslyn error");
	});

	it("reads standard error too and ignores clean output", () => {
		expect(findAnalyzerLoadError("clean", "LoggerException: boom")).toBe("LoggerException");
		expect(findAnalyzerLoadError("Inspecting MFTLib.sln\nFinished", undefined)).toBeNull();
		expect(findAnalyzerLoadError("roslyn error")).toBeNull();
	});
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

	it("leaves a C++-only pass alone", async () => {
		const outcome = await runJbTarget(context, request(false), analyze);
		expect(outcome.failures).toHaveLength(0);
	});
});
