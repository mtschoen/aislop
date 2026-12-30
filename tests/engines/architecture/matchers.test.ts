import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { getArchitectureCandidateFiles } from "../../../src/engines/architecture/file-scope.js";
import { architectureEngine } from "../../../src/engines/architecture/index.js";
import { checkRules } from "../../../src/engines/architecture/matchers.js";
import type { ArchitectureRule } from "../../../src/engines/architecture/rule-loader.js";
import type { EngineContext } from "../../../src/engines/types.js";
import { removeFixtureDirectory } from "../../helpers/remove-fixture-directory.js";

let temporaryDirectory: string;

const writeSource = (relativePath: string, content: string): string => {
	const filePath = path.join(temporaryDirectory, relativePath);
	fs.mkdirSync(path.dirname(filePath), { recursive: true });
	fs.writeFileSync(filePath, content, "utf8");
	return filePath;
};

const contextFor = (...files: string[]): EngineContext => ({
	rootDirectory: temporaryDirectory,
	files,
	languages: ["typescript"],
	frameworks: [],
	installedTools: {},
	config: {
		quality: { maxFunctionLoc: 80, maxFileLoc: 400, maxNesting: 5, maxParams: 6 },
		security: { audit: false, auditTimeout: 0 },
		lint: { typecheck: false, expoDoctor: false },
	},
});

const rule = (
	name: string,
	type: ArchitectureRule["type"],
	options: Partial<ArchitectureRule>,
): ArchitectureRule => ({ name, type, severity: "error", ...options });

beforeEach(() => {
	temporaryDirectory = fs.mkdtempSync(path.join(os.tmpdir(), "aislop-architecture-matchers-"));
});

afterEach(async () => {
	vi.restoreAllMocks();
	await removeFixtureDirectory(temporaryDirectory);
});

describe("architecture candidate files", () => {
	it.each([
		{
			name: "omitted excludes",
			scope: {},
			expected: ["src/core.ts", "src/internal/helper.ts", "src/legacy.ts"],
		},
		{
			name: "empty excludes",
			scope: { excludePatterns: [] },
			expected: ["src/core.ts", "src/internal/helper.ts", "src/legacy.ts"],
		},
		{
			name: "directory and file globs",
			scope: { excludePatterns: ["src/internal/**", "src/leg*.ts"] },
			expected: ["src/core.ts"],
		},
	])("selects candidate paths with $name", ({ scope, expected }) => {
		const trackedArtifactFiles = [
			writeSource("src/core.ts", "export {};\n"),
			writeSource("src/internal/helper.ts", "export {};\n"),
			writeSource("src/legacy.ts", "export {};\n"),
		];

		const candidates = getArchitectureCandidateFiles({
			...contextFor(),
			trackedArtifactFiles,
			...scope,
		});

		expect(candidates.map(({ relativePath }) => relativePath)).toEqual(expected);
	});
});

describe("architecture rule matchers", () => {
	it.each([
		{
			name: "ECMAScript imports and require calls",
			relativePath: "src/client.ts",
			content: [
				'import React from "react";',
				'const logger = require("@internal/logger");',
				'export { safe } from "./safe";',
			].join("\n"),
			match: "@internal",
			expectedImport: "@internal/logger",
			expectedLine: 2,
		},
		{
			name: "Python imports",
			relativePath: "src/client.py",
			content: "import requests\nfrom domain.service import fetch\n",
			match: "domain.service",
			expectedImport: "domain.service",
			expectedLine: 2,
		},
		{
			name: "Go single and grouped imports",
			relativePath: "src/client.go",
			content: ['import "fmt"', "import (", '\t"company/internal/log"', '\t"net/http"', ")"].join(
				"\n",
			),
			match: "company/internal",
			expectedImport: "company/internal/log",
			expectedLine: 3,
		},
	])(
		"finds forbidden $name",
		async ({ relativePath, content, match, expectedImport, expectedLine }) => {
			const filePath = writeSource(relativePath, content);

			const diagnostics = await checkRules(contextFor(filePath), [
				rule("forbidden-dependency", "forbid_import", { match }),
			]);

			expect(diagnostics).toHaveLength(1);
			expect(diagnostics[0]).toMatchObject({
				filePath: relativePath,
				rule: "arch/forbidden-dependency",
				line: expectedLine,
				message: expect.stringContaining(expectedImport),
				fixable: false,
			});
		},
	);

	it("applies path-scoped import rules with globstar, character classes, and wildcards", async () => {
		const matchingFile = writeSource(
			"src/features/a1.ts",
			'import data from "@private/service/data";\n',
		);
		const otherFile = writeSource(
			"lib/features/a1.ts",
			'import data from "@private/service/data";\n',
		);

		const diagnostics = await checkRules(contextFor(matchingFile, otherFile), [
			rule("feature-boundary", "forbid_import_from_path", {
				from: "src/**/[ab]?.ts",
				forbid: "@private/**",
			}),
		]);

		expect(diagnostics).toHaveLength(1);
		expect(diagnostics[0]).toMatchObject({
			filePath: "src/features/a1.ts",
			rule: "arch/feature-boundary",
			line: 1,
		});
	});

	it("matches literal unmatched brackets in path-scoped rules", async () => {
		const filePath = writeSource("src/[handler.ts", 'import logger from "@internal/logger";\n');

		const diagnostics = await checkRules(contextFor(filePath), [
			rule("literal-bracket", "forbid_import_from_path", {
				from: "src/[handler.ts",
				forbid: "@internal/**",
			}),
		]);

		expect(diagnostics).toEqual([
			expect.objectContaining({
				filePath: "src/[handler.ts",
				rule: "arch/literal-bracket",
				line: 1,
			}),
		]);
	});

	it("rejects a forbidden import fragment inside a prefixed path", async () => {
		const filePath = writeSource(
			"src/client.ts",
			'import logger from "virtual:@internal/logger";\n',
		);

		const diagnostics = await checkRules(contextFor(filePath), [
			rule("internal-fragment", "forbid_import_from_path", {
				from: "src/*.ts",
				forbid: "@internal/**",
			}),
		]);

		expect(diagnostics).toEqual([
			expect.objectContaining({
				filePath: "src/client.ts",
				rule: "arch/internal-fragment",
				message: expect.stringContaining("virtual:@internal/logger"),
			}),
		]);
	});

	it("reports a missing required pattern only in matching files", async () => {
		const missingPattern = writeSource("src/handler.ts", "export const handler = () => true;\n");
		const presentPattern = writeSource(
			"src/audited.ts",
			"audit();\nexport const handler = () => true;\n",
		);
		const outsideScope = writeSource("lib/handler.ts", "export const handler = () => true;\n");

		const diagnostics = await checkRules(contextFor(missingPattern, presentPattern, outsideScope), [
			rule("audit-handlers", "require_pattern", { where: "src/*.ts", pattern: "audit()" }),
		]);

		expect(diagnostics).toEqual([
			expect.objectContaining({
				filePath: "src/handler.ts",
				rule: "arch/audit-handlers",
				line: 0,
				message: expect.stringContaining("audit()"),
			}),
		]);
	});

	it("ignores incomplete and unknown rules", async () => {
		const filePath = writeSource("src/client.ts", 'import React from "react";\n');
		const unknownRule = {
			name: "future-rule",
			type: "future_rule",
			severity: "warning",
		} as unknown as ArchitectureRule;

		const diagnostics = await checkRules(contextFor(filePath), [
			rule("missing-match", "forbid_import", {}),
			rule("missing-path-options", "forbid_import_from_path", {}),
			rule("missing-pattern-options", "require_pattern", {}),
			unknownRule,
		]);

		expect(diagnostics).toEqual([]);
	});

	it("skips source files that become unreadable during the scan", async () => {
		const filePath = writeSource("src/client.ts", 'import React from "react";\n');
		const originalReadFileSync = fs.readFileSync;
		vi.spyOn(fs, "readFileSync").mockImplementation((requestedPath, options) => {
			if (requestedPath === filePath) throw new Error("permission denied");
			return originalReadFileSync(requestedPath, options as never) as ReturnType<
				typeof fs.readFileSync
			>;
		});

		const diagnostics = await checkRules(contextFor(filePath), [
			rule("no-react", "forbid_import", { match: "react" }),
		]);

		expect(diagnostics).toEqual([]);
	});

	it("forbids patterns in C# files with exact 1-based line numbers and leaves clean files green", async () => {
		const violating = writeSource(
			"src/Ui/MainView.cs",
			[
				"namespace App.Ui;",
				"public class MainView {",
				"    public void Run() { NativeInterop.Call(); }",
				"}",
			].join("\n"),
		);
		const clean = writeSource(
			"src/Ui/CleanView.cs",
			"namespace App.Ui;\npublic class CleanView {}\n",
		);

		const diagnostics = await checkRules(contextFor(violating, clean), [
			rule("ui-no-native-interop", "forbid_pattern", {
				where: "src/Ui/**/*.cs",
				pattern: "NativeInterop",
				message: "UI must not call NativeInterop directly",
			}),
		]);

		expect(diagnostics).toEqual([
			expect.objectContaining({
				filePath: "src/Ui/MainView.cs",
				rule: "arch/ui-no-native-interop",
				severity: "error",
				line: 3,
				column: 0,
				message: "UI must not call NativeInterop directly",
				fixable: false,
			}),
		]);
	});

	it("forbids patterns in .csproj, .props, and .axaml files", async () => {
		writeSource(
			"src/Ui/Ui.csproj",
			[
				'<Project Sdk="Microsoft.NET.Sdk">',
				"  <ItemGroup>",
				'    <ProjectReference Include="..\\Native\\Native.csproj" />',
				"  </ItemGroup>",
				"</Project>",
			].join("\n"),
		);
		writeSource(
			"src/Ui/Clean.csproj",
			'<Project Sdk="Microsoft.NET.Sdk"><ItemGroup><ProjectReference Include="..\\Core\\Core.csproj" /></ItemGroup></Project>\n',
		);
		writeSource(
			"src/Ui/Directory.Build.props",
			"<Project><PropertyGroup><UseNative>true</UseNative></PropertyGroup></Project>\n",
		);
		writeSource("src/Ui/MainWindow.axaml", "<Window>\n  <NativeHost />\n</Window>\n");

		const diagnostics = await checkRules(contextFor(), [
			rule("ui-no-native-project", "forbid_pattern", {
				where: ["src/Ui/**/*.csproj", "src/Ui/**/*.props", "src/Ui/**/*.axaml"],
				pattern: ["Native.csproj", "UseNative", "NativeHost"],
			}),
		]);

		expect(diagnostics).toHaveLength(3);
		expect(diagnostics.map((d) => `${d.filePath}:${d.line}`).sort()).toEqual([
			"src/Ui/Directory.Build.props:1",
			"src/Ui/MainWindow.axaml:2",
			"src/Ui/Ui.csproj:3",
		]);
	});

	it("emits one finding per line when multiple patterns match on the same line and handles CRLF", async () => {
		writeSource(
			"src/Ui/Multi.cs",
			"line1\r\nNativeInterop.Call(UnsafeHandle);\r\nSafeLine();\r\nUnsafeHandle.Close();\r\n",
		);

		const diagnostics = await checkRules(contextFor(), [
			rule("no-native-tokens", "forbid_pattern", {
				where: "src/Ui/**/*.cs",
				pattern: ["NativeInterop", "UnsafeHandle"],
			}),
		]);

		expect(diagnostics).toHaveLength(2);
		expect(diagnostics.map((d) => d.line)).toEqual([2, 4]);
	});

	it("honors except globs (string and array) on forbid_pattern and require_pattern", async () => {
		writeSource("src/Ui/MainView.cs", "NativeInterop.Call();\n");
		writeSource("src/Ui/Adapters/Bridge.cs", "NativeInterop.Call();\n");
		writeSource("src/Ui/Legacy/OldView.cs", "NativeInterop.Call();\n");

		const diagnostics = await checkRules(contextFor(), [
			rule("ui-no-native", "forbid_pattern", {
				where: "src/Ui/**/*.cs",
				except: ["src/Ui/Adapters/**", "src/Ui/Legacy/*.cs"],
				pattern: "NativeInterop",
			}),
			rule("ui-require-header", "require_pattern", {
				where: "src/Ui/**/*.cs",
				except: "src/Ui/MainView.cs",
				pattern: "namespace",
			}),
		]);

		expect(
			diagnostics.filter((d) => d.rule === "arch/ui-no-native").map((d) => d.filePath),
		).toEqual(["src/Ui/MainView.cs"]);
		expect(
			diagnostics
				.filter((d) => d.rule === "arch/ui-require-header")
				.map((d) => d.filePath)
				.sort(),
		).toEqual(["src/Ui/Adapters/Bridge.cs", "src/Ui/Legacy/OldView.cs"]);
	});

	it("honors excludePatterns, includePatterns, auto-generated headers, and trackedArtifactFiles scope", async () => {
		const includedCsproj = writeSource(
			"src/Ui/Ui.csproj",
			'<ProjectReference Include="Native.csproj" />\n',
		);
		writeSource("src/Excluded/Bad.csproj", '<ProjectReference Include="Native.csproj" />\n');
		writeSource("src/Ui/Other.csproj", '<ProjectReference Include="Native.csproj" />\n');
		writeSource("src/Ui/Auto.cs", "// <auto-generated />\nNativeInterop.Call();\n");

		const scopedDiagnostics = await checkRules(
			{
				...contextFor(),
				trackedArtifactFiles: [includedCsproj],
			},
			[
				rule("no-native-csproj", "forbid_pattern", {
					where: "**/*.csproj",
					pattern: "Native.csproj",
				}),
			],
		);
		expect(scopedDiagnostics.map((d) => d.filePath)).toEqual(["src/Ui/Ui.csproj"]);

		const filteredDiagnostics = await checkRules(
			{
				...contextFor(),
				includePatterns: ["src/**"],
				excludePatterns: ["src/Excluded/**", "src/Ui/Other.csproj"],
			},
			[
				rule("no-native-all", "forbid_pattern", {
					where: ["**/*.csproj", "**/*.cs"],
					pattern: ["Native.csproj", "NativeInterop"],
				}),
			],
		);
		expect(filteredDiagnostics.map((d) => d.filePath)).toEqual(["src/Ui/Ui.csproj"]);
	});

	it("skips test files by default and checks them when includeTests is true while keeping vendor/dist excluded", async () => {
		writeSource("tests/UiTests.cs", "NativeInterop.Call();\n");
		writeSource("src/Ui/ViewTests.cs", "NativeInterop.Call();\n");
		writeSource("vendor/ThirdParty.cs", "NativeInterop.Call();\n");
		writeSource("dist/Built.cs", "NativeInterop.Call();\n");

		const defaultDiagnostics = await checkRules(contextFor(), [
			rule("no-native-default", "forbid_pattern", {
				where: "**/*.cs",
				pattern: "NativeInterop",
			}),
		]);
		expect(defaultDiagnostics).toEqual([]);

		const withTestsDiagnostics = await checkRules(contextFor(), [
			rule("no-native-with-tests", "forbid_pattern", {
				where: "**/*.cs",
				pattern: "NativeInterop",
				includeTests: true,
			}),
		]);
		expect(withTestsDiagnostics.map((d) => d.filePath).sort()).toEqual([
			"src/Ui/ViewTests.cs",
			"tests/UiTests.cs",
		]);
	});

	it("honors .gitignore in a git repository and runs end-to-end through architectureEngine", async () => {
		execFileSync("git", ["init", "-q"], { cwd: temporaryDirectory });
		writeSource(".gitignore", "ignored/\n");
		writeSource("ignored/Hidden.cs", "NativeInterop.Call();\n");
		writeSource("src/Ui/MainView.cs", "namespace App.Ui;\nNativeInterop.Call();\n");
		writeSource(
			"src/Ui/Ui.csproj",
			'<Project>\n  <ProjectReference Include="..\\Native\\Native.csproj" />\n</Project>\n',
		);
		const rulesPath = writeSource(
			".aislop/rules.yml",
			[
				"rules:",
				"  - name: ui-no-native",
				"    type: forbid_pattern",
				"    where:",
				'      - "src/Ui/**/*.cs"',
				'      - "src/Ui/**/*.csproj"',
				'      - "ignored/**/*.cs"',
				"    pattern:",
				'      - "NativeInterop"',
				'      - "Native.csproj"',
				"    severity: error",
			].join("\n"),
		);

		const result = await architectureEngine.run({
			...contextFor(),
			config: { ...contextFor().config, architectureRulesPath: rulesPath },
		});

		expect(result.skipped).toBe(false);
		expect(result.diagnostics.map((d) => `${d.filePath}:${d.line}`).sort()).toEqual([
			"src/Ui/MainView.cs:2",
			"src/Ui/Ui.csproj:2",
		]);

		// Malformed rules file fails closed with architecture/invalid-rules
		fs.writeFileSync(rulesPath, "rules: [\n", "utf8");
		const malformedResult = await architectureEngine.run({
			...contextFor(),
			config: { ...contextFor().config, architectureRulesPath: rulesPath },
		});
		expect(malformedResult.skipped).toBe(false);
		expect(malformedResult.diagnostics).toEqual([
			expect.objectContaining({
				filePath: ".aislop/rules.yml",
				rule: "architecture/invalid-rules",
				severity: "error",
			}),
		]);
	});
});
