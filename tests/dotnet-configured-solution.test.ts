import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
	findDiscoveredDotnetTargets,
	findDotnetTargets,
	findJbTargets,
	keepRepoOwnedDiagnostics,
	projectsSkippedNotice,
} from "../src/engines/dotnet-targets.js";
import type { Diagnostic, EngineContext } from "../src/engines/types.js";

const context = (rootDirectory: string, solution?: string): EngineContext => ({
	rootDirectory,
	languages: ["csharp"],
	frameworks: [],
	installedTools: {},
	config: {
		quality: { maxFunctionLoc: 80, maxFileLoc: 400, maxNesting: 5, maxParams: 6 },
		security: { audit: false, auditTimeout: 0 },
		lint: {
			typecheck: false,
			expoDoctor: false,
			csharp: {
				projectEvaluation: true,
				jb: true,
				roslynator: true,
				jbSeverityFloor: "WARNING",
				jbExcludeTypes: [],
				solution,
			},
		},
	},
});

const finding = (filePath: string): Diagnostic => ({
	filePath,
	engine: "lint",
	rule: "dotnet/IDE0007",
	severity: "warning",
	message: "use 'var' instead of explicit type",
	help: "",
	line: 3,
	column: 5,
	category: "C# Lint",
	fixable: false,
});

// A Unity repo: the generated solution and project files sit in the host
// project folder, gitignored, with no restore evidence.
const writeUnityLayout = (root: string): string => {
	execFileSync("git", ["init", "-q"], { cwd: root, stdio: "ignore" });
	fs.writeFileSync(path.join(root, ".gitignore"), "*.sln\n*.csproj\nLibrary/\n");
	const host = path.join(root, "Projects", "Host");
	fs.mkdirSync(host, { recursive: true });
	fs.writeFileSync(path.join(host, "Host.sln"), "");
	fs.writeFileSync(path.join(host, "Com.Example.Editor.csproj"), "");
	return host;
};

describe("lint.csharp.solution", () => {
	let tmpDir: string;

	beforeEach(() => {
		tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "aislop-solution-"));
	});

	afterEach(() => {
		fs.rmSync(tmpDir, { recursive: true, force: true });
	});

	it("discovery finds nothing to analyze in a Unity layout", () => {
		writeUnityLayout(tmpDir);
		expect(findDotnetTargets(context(tmpDir)).targets).toEqual([]);
		expect(findJbTargets(context(tmpDir)).targets).toEqual([]);
	});

	it("analyzes a named solution even though it is gitignored, below the root and unrestored", () => {
		const host = writeUnityLayout(tmpDir);
		const named = context(tmpDir, "Projects/Host/Host.sln");
		expect(findDotnetTargets(named).targets).toEqual([path.join(host, "Host.sln")]);
		expect(findJbTargets(named).targets).toEqual([path.join(host, "Host.sln")]);
	});

	it("resolves a named solution outside the scan root", () => {
		const repo = path.join(tmpDir, "repo");
		const outside = path.join(tmpDir, "host", "Host.sln");
		fs.mkdirSync(repo);
		fs.mkdirSync(path.dirname(outside));
		fs.writeFileSync(outside, "");
		expect(findDotnetTargets(context(repo, "../host/Host.sln")).targets).toEqual([outside]);
	});

	it("reports a missing named solution instead of falling back to discovery", () => {
		fs.writeFileSync(path.join(tmpDir, "Root.sln"), "");
		const selection = findDotnetTargets(context(tmpDir, "Projects/Host/Host.sln"));
		expect(selection.targets).toEqual([]);
		const notice = projectsSkippedNotice(selection, tmpDir);
		expect(notice).toHaveLength(1);
		expect(notice[0].rule).toBe("dotnet/solution-missing");
		expect(notice[0].severity).toBe("warning");
		expect(notice[0].filePath).toBe(".aislop/config.yaml");
	});

	it("never hands a named solution to the rewriting fix pass", () => {
		writeUnityLayout(tmpDir);
		const named = context(tmpDir, "Projects/Host/Host.sln");
		expect(findDiscoveredDotnetTargets(named).targets).toEqual([]);
	});
});

describe("keepRepoOwnedDiagnostics", () => {
	let tmpDir: string;

	beforeEach(() => {
		tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "aislop-owned-"));
		writeUnityLayout(tmpDir);
	});

	afterEach(() => {
		fs.rmSync(tmpDir, { recursive: true, force: true });
	});

	it("keeps findings in tracked repo files", () => {
		const source = path.join(tmpDir, "Packages", "com.example", "Editor", "Scanner.cs");
		fs.mkdirSync(path.dirname(source), { recursive: true });
		fs.writeFileSync(source, "");
		const kept = finding("Packages/com.example/Editor/Scanner.cs");
		expect(keepRepoOwnedDiagnostics([kept], tmpDir)).toEqual([kept]);
	});

	it("drops findings outside the scan root and under gitignored caches", () => {
		const outside = finding("../other-repo/Assets/Game.cs");
		const cached = finding("Projects/Host/Library/PackageCache/com.unity.foo/Foo.cs");
		expect(keepRepoOwnedDiagnostics([outside, cached], tmpDir)).toEqual([]);
	});

	it("keeps notices, which carry no source line", () => {
		const notice = { ...finding(".aislop/config.yaml"), line: 0, rule: "dotnet/solution-missing" };
		expect(keepRepoOwnedDiagnostics([notice], tmpDir)).toEqual([notice]);
	});
});
