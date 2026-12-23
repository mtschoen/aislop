import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { DEFAULT_CONFIG } from "../src/config/defaults.js";
import type { AislopConfig } from "../src/config/index.js";
import type { Diagnostic, EngineContext } from "../src/engines/types.js";
import { removeFixtureDirectory } from "./helpers/remove-fixture-directory.js";

const { getChangedFilesMock, getStagedFilesMock, runKnipMock } = vi.hoisted(() => ({
	getChangedFilesMock: vi.fn<() => string[]>(),
	getStagedFilesMock: vi.fn<() => string[]>(),
	runKnipMock: vi.fn<(rootDirectory: string) => Promise<Diagnostic[]>>(),
}));

vi.mock("../src/utils/git.js", () => ({
	baseRefExists: () => true,
	getChangedFiles: getChangedFilesMock,
	getChangedLineMap: () => new Map(),
	getStagedFiles: getStagedFilesMock,
}));

vi.mock("../src/utils/project-file-list.js", async (importOriginal) => {
	const actual = await importOriginal<typeof import("../src/utils/project-file-list.js")>();
	return {
		...actual,
		enumerateProjectFiles: actual.enumerateProjectFilesFromDisk,
	};
});

vi.mock("../src/utils/git-ignore.js", () => ({
	dropGitIgnoredPaths: (_rootDirectory: string, absolutePaths: string[]) => absolutePaths,
	getGitIgnoredPaths: () => new Set<string>(),
	getIgnoredPaths: () => new Set<string>(),
	resetGitIgnoreCacheForTests: () => undefined,
	resetGitIgnoreSnapshots: () => undefined,
}));

vi.mock("../src/utils/discovery-tools.js", () => ({
	TOOLS_TO_CHECK: [],
	checkInstalledTools: async () => ({}),
}));

vi.mock("../src/engines/code-quality/knip.js", async (importOriginal) => {
	const actual = await importOriginal<typeof import("../src/engines/code-quality/knip.js")>();
	return {
		...actual,
		runKnip: runKnipMock,
	};
});

const { scanCommand } = await import("../src/commands/scan.js");
const { codeQualityEngine } = await import("../src/engines/code-quality/index.js");

interface ScanJsonReport {
	score: number | null;
	diagnostics: Diagnostic[];
}

const makeKnipDiagnostic = (
	filePath: string,
	rule: string,
	message: string,
	category = "Dead Code",
): Diagnostic => ({
	filePath,
	engine: "code-quality",
	rule,
	severity: "warning",
	message,
	help: "",
	line: 1,
	column: 1,
	category,
	fixable: false,
});

const writeFixtureFile = (rootDirectory: string, relativePath: string, content: string): string => {
	const absolutePath = path.join(rootDirectory, relativePath);
	fs.mkdirSync(path.dirname(absolutePath), { recursive: true });
	fs.writeFileSync(absolutePath, content, "utf-8");
	return absolutePath;
};

const buildCodeQualityOnlyConfiguration = (): AislopConfig => ({
	...DEFAULT_CONFIG,
	engines: {
		format: false,
		lint: false,
		"code-quality": true,
		"ai-slop": false,
		architecture: false,
		security: false,
	},
	security: { ...DEFAULT_CONFIG.security, audit: false },
	telemetry: { enabled: false },
});

const buildEngineContext = (
	rootDirectory: string,
	overrides: Partial<EngineContext> = {},
): EngineContext => ({
	rootDirectory,
	languages: ["typescript"],
	frameworks: ["none"],
	installedTools: {},
	config: {
		quality: DEFAULT_CONFIG.quality,
		security: { audit: false, auditTimeout: 0 },
		lint: DEFAULT_CONFIG.lint,
	},
	...overrides,
});

const readCapturedJsonReport = (): ScanJsonReport => {
	const calls = vi.mocked(console.log).mock.calls;
	const serialized = calls[calls.length - 1]?.[0];
	if (typeof serialized !== "string") {
		throw new Error("Expected JSON report on console.log");
	}
	return JSON.parse(serialized) as ScanJsonReport;
};

const filterKnipDiagnostics = (diagnostics: readonly Diagnostic[]): Diagnostic[] =>
	diagnostics.filter((diagnostic) => diagnostic.rule.startsWith("knip/"));

describe("Knip file-scope gating and filtering", () => {
	let rootDirectory: string;
	let markdownPath: string;
	let selectedSourcePath: string;
	let untouchedSourcePath: string;
	let untouchedTestPath: string;
	let knownKnipDiagnostics: Diagnostic[];

	beforeEach(() => {
		rootDirectory = fs.mkdtempSync(path.join(os.tmpdir(), "aislop-knip-scope-"));
		writeFixtureFile(
			rootDirectory,
			"package.json",
			JSON.stringify({ name: "fixture", devDependencies: { knip: "^6.0.0" } }),
		);
		writeFixtureFile(rootDirectory, "tsconfig.json", "{}\n");
		markdownPath = writeFixtureFile(rootDirectory, "README.md", "# Updated notes\n");
		selectedSourcePath = writeFixtureFile(
			rootDirectory,
			path.join("src", "changed.ts"),
			"export const changedValue = 1;\n",
		);
		untouchedSourcePath = writeFixtureFile(
			rootDirectory,
			path.join("src", "untouched.ts"),
			"export const untouchedExport = 2;\nexport type UntouchedType = string;\n",
		);
		untouchedTestPath = writeFixtureFile(
			rootDirectory,
			path.join("tests", "untouched.test.ts"),
			"export const helper = true;\n",
		);

		knownKnipDiagnostics = [
			makeKnipDiagnostic("src/changed.ts", "knip/exports", "Unused export: changedValue"),
			makeKnipDiagnostic("src/untouched.ts", "knip/exports", "Unused export: untouchedExport"),
			makeKnipDiagnostic("src/untouched.ts", "knip/types", "Unused type: UntouchedType"),
			makeKnipDiagnostic("src/untouched.ts", "knip/files", "Unused file"),
			makeKnipDiagnostic(
				"tests/untouched.test.ts",
				"knip/binaries",
				"Unlisted binary: bwrap",
				"Dependencies",
			),
			makeKnipDiagnostic(
				"package.json",
				"knip/dependencies",
				"Unused dependency: left-pad",
				"Dependencies",
			),
		];

		getChangedFilesMock.mockReset();
		getStagedFilesMock.mockReset();
		runKnipMock.mockReset();
		runKnipMock.mockResolvedValue(knownKnipDiagnostics);
		vi.spyOn(console, "log").mockImplementation(() => undefined);
	});

	afterEach(async () => {
		vi.restoreAllMocks();
		await removeFixtureDirectory(rootDirectory);
	});

	it.each([
		{ id: "changes-markdown-issue-196", changes: true, staged: false },
		{ id: "staged-markdown-issue-196", changes: false, staged: true },
	])("skips Knip on a Markdown-only diff ($id)", async ({ changes, staged }) => {
		getChangedFilesMock.mockReturnValue([markdownPath]);
		getStagedFilesMock.mockReturnValue([markdownPath]);

		await scanCommand(rootDirectory, buildCodeQualityOnlyConfiguration(), {
			changes,
			staged,
			verbose: false,
			json: true,
			showHeader: false,
			printBrand: false,
		});

		const report = readCapturedJsonReport();
		expect(runKnipMock).not.toHaveBeenCalled();
		expect(filterKnipDiagnostics(report.diagnostics)).toEqual([]);
	});

	it.each([
		{ id: "changes-typescript-issue-196", changes: true, staged: false },
		{ id: "staged-typescript-issue-196", changes: false, staged: true },
	])(
		"filters Knip diagnostics to the selected TypeScript file ($id)",
		async ({ changes, staged }) => {
			getChangedFilesMock.mockReturnValue([selectedSourcePath]);
			getStagedFilesMock.mockReturnValue([selectedSourcePath]);

			await scanCommand(rootDirectory, buildCodeQualityOnlyConfiguration(), {
				changes,
				staged,
				verbose: false,
				json: true,
				showHeader: false,
				printBrand: false,
			});

			const report = readCapturedJsonReport();
			expect(runKnipMock).toHaveBeenCalledTimes(1);
			expect(runKnipMock).toHaveBeenCalledWith(rootDirectory);
			expect(filterKnipDiagnostics(report.diagnostics)).toEqual([
				expect.objectContaining({
					filePath: "src/changed.ts",
					rule: "knip/exports",
					message: "Unused export: changedValue",
				}),
			]);
			expect(report.score).toBe(95);
		},
	);

	it.each([
		{
			id: "explicit-include-issue-219",
			configInclude: ["src/changed.ts"],
			optionInclude: ["src/changed.ts"],
			expectedPairs: [{ rule: "knip/exports", filePath: "src/changed.ts" }],
		},
		{
			id: "no-flag-full-scan-control",
			configInclude: [],
			optionInclude: undefined,
			expectedPairs: [
				{ rule: "knip/exports", filePath: "src/changed.ts" },
				{ rule: "knip/exports", filePath: "src/untouched.ts" },
				{ rule: "knip/types", filePath: "src/untouched.ts" },
				{ rule: "knip/files", filePath: "src/untouched.ts" },
				{ rule: "knip/binaries", filePath: "tests/untouched.test.ts" },
				{ rule: "knip/dependencies", filePath: "package.json" },
			],
		},
		{
			id: "config-include-only-unchanged",
			configInclude: ["src/changed.ts"],
			optionInclude: undefined,
			expectedPairs: [
				{ rule: "knip/exports", filePath: "src/changed.ts" },
				{ rule: "knip/exports", filePath: "src/untouched.ts" },
				{ rule: "knip/types", filePath: "src/untouched.ts" },
				{ rule: "knip/files", filePath: "src/untouched.ts" },
				{ rule: "knip/binaries", filePath: "tests/untouched.test.ts" },
				{ rule: "knip/dependencies", filePath: "package.json" },
			],
		},
	])(
		"scopes Knip findings only for explicit CLI include ($id)",
		async ({ configInclude, optionInclude, expectedPairs }) => {
			const configuration = {
				...buildCodeQualityOnlyConfiguration(),
				include: configInclude,
			};

			await scanCommand(rootDirectory, configuration, {
				changes: false,
				staged: false,
				verbose: false,
				json: true,
				showHeader: false,
				printBrand: false,
				...(optionInclude ? { include: optionInclude } : {}),
			});

			const report = readCapturedJsonReport();
			expect(runKnipMock).toHaveBeenCalledTimes(1);
			expect(runKnipMock).toHaveBeenCalledWith(rootDirectory);
			expect(
				filterKnipDiagnostics(report.diagnostics).map(({ rule, filePath }) => ({
					rule,
					filePath,
				})),
			).toEqual(expectedPairs);
		},
	);

	it.each([
		{ id: "changes-mts", changes: true, staged: false, extension: "mts" },
		{ id: "staged-mts", changes: false, staged: true, extension: "mts" },
		{ id: "changes-cts", changes: true, staged: false, extension: "cts" },
		{ id: "staged-cts", changes: false, staged: true, extension: "cts" },
	])(
		"retains only the selected TypeScript module diagnostic ($id)",
		async ({ changes, staged, extension }) => {
			const selectedModulePath = writeFixtureFile(
				rootDirectory,
				path.join("src", `next.${extension}`),
				"export const usedFromModule = 1;\nexport const unusedFromModule = 2;\n",
			);
			const expectedFilePath = `src/next.${extension}`;
			getChangedFilesMock.mockReturnValue([selectedModulePath]);
			getStagedFilesMock.mockReturnValue([selectedModulePath]);
			runKnipMock.mockResolvedValue([
				...knownKnipDiagnostics,
				makeKnipDiagnostic(expectedFilePath, "knip/exports", "Unused export: unusedFromModule"),
			]);

			await scanCommand(rootDirectory, buildCodeQualityOnlyConfiguration(), {
				changes,
				staged,
				verbose: false,
				json: true,
				showHeader: false,
				printBrand: false,
			});

			const report = readCapturedJsonReport();
			expect(filterKnipDiagnostics(report.diagnostics)).toEqual([
				expect.objectContaining({
					filePath: expectedFilePath,
					rule: "knip/exports",
					message: "Unused export: unusedFromModule",
				}),
			]);
		},
	);

	it.each([
		{
			id: "selected-test-file",
			expectedFilePath: "tests/selected.test.js",
			languages: ["javascript"] as const,
			makeSelection: (root: string): Partial<EngineContext> => ({
				testFiles: [writeFixtureFile(root, path.join("tests", "selected.test.js"), "export {};\n")],
			}),
		},
		{
			id: "selected-declaration-file",
			expectedFilePath: "src/types.d.ts",
			languages: ["typescript"] as const,
			makeSelection: (root: string): Partial<EngineContext> => ({
				files: [
					writeFixtureFile(root, path.join("src", "types.d.ts"), "export type Id = string;\n"),
				],
			}),
		},
		{
			id: "selected-root-manifest",
			expectedFilePath: "package.json",
			languages: ["python"] as const,
			makeSelection: (root: string): Partial<EngineContext> => ({
				files: [writeFixtureFile(root, path.join("scripts", "sync.py"), "VALUE = 1\n")],
				testFiles: [],
				dependencyAuditFiles: [path.join(root, "package.json")],
			}),
		},
		{
			id: "selected-nested-manifest-native-separators",
			expectedFilePath: "packages/web/package.json",
			languages: ["python"] as const,
			makeSelection: (root: string): Partial<EngineContext> => ({
				files: [writeFixtureFile(root, path.join("scripts", "build.py"), "VALUE = 1\n")],
				testFiles: [],
				dependencyAuditFiles: [
					writeFixtureFile(
						root,
						path.join("packages", "web", "package.json"),
						JSON.stringify({ name: "@fixture/web" }),
					),
				],
			}),
		},
	])(
		"runs Knip and retains only the in-scope diagnostic for $id",
		async ({ expectedFilePath, languages, makeSelection }) => {
			runKnipMock.mockResolvedValue([
				...knownKnipDiagnostics,
				makeKnipDiagnostic("tests/selected.test.js", "knip/exports", "Unused export: testHelper"),
				makeKnipDiagnostic("src/types.d.ts", "knip/types", "Unused type: Id"),
				makeKnipDiagnostic(
					"packages/web/package.json",
					"knip/devDependencies",
					"Unused devDependency: vitest",
					"Dependencies",
				),
			]);

			const result = await codeQualityEngine.run(
				buildEngineContext(rootDirectory, {
					languages: [...languages],
					dependencyAuditScope: "files",
					projectFiles: [untouchedSourcePath],
					...makeSelection(rootDirectory),
				}),
			);

			expect(runKnipMock).toHaveBeenCalledTimes(1);
			expect(filterKnipDiagnostics(result.diagnostics)).toEqual([
				expect.objectContaining({ filePath: expectedFilePath }),
			]);
		},
	);

	it.each([
		{
			id: "non-js-manifest-only",
			makeOverrides: (root: string): Partial<EngineContext> => {
				const pythonManifest = writeFixtureFile(
					root,
					"pyproject.toml",
					'[project]\nname = "fixture"\n',
				);
				const nonManifestJson = writeFixtureFile(root, "not-package.json", "{}\n");
				return {
					languages: ["typescript", "python"],
					dependencyAuditScope: "files",
					files: [nonManifestJson],
					dependencyAuditFiles: [pythonManifest],
					projectFiles: [untouchedSourcePath, untouchedTestPath],
					trackedArtifactFiles: [pythonManifest, nonManifestJson, untouchedSourcePath],
				};
			},
		},
		{
			id: "project-local-tools-disabled",
			makeOverrides: (): Partial<EngineContext> => ({
				dependencyAuditScope: "files",
				files: [selectedSourcePath],
				config: {
					quality: DEFAULT_CONFIG.quality,
					security: { audit: false, auditTimeout: 0 },
					lint: DEFAULT_CONFIG.lint,
					allowProjectLocalTools: false,
				},
			}),
		},
		{
			id: "full-scope-without-js-or-ts",
			makeOverrides: (root: string): Partial<EngineContext> => ({
				languages: ["python"],
				dependencyAuditScope: "full",
				files: [writeFixtureFile(root, path.join("scripts", "only.py"), "VALUE = 1\n")],
			}),
		},
	])("skips Knip for $id", async ({ makeOverrides }) => {
		const result = await codeQualityEngine.run(
			buildEngineContext(rootDirectory, makeOverrides(rootDirectory)),
		);

		expect(runKnipMock).not.toHaveBeenCalled();
		expect(filterKnipDiagnostics(result.diagnostics)).toEqual([]);
	});

	it.each([
		{ id: "full-scope", dependencyAuditScope: "full" as const },
		{ id: "unspecified-scope", dependencyAuditScope: undefined },
	])("retains repository-wide Knip diagnostics for $id", async ({ dependencyAuditScope }) => {
		const result = await codeQualityEngine.run(
			buildEngineContext(rootDirectory, {
				dependencyAuditScope,
				files: [selectedSourcePath],
			}),
		);

		expect(runKnipMock).toHaveBeenCalledTimes(1);
		expect(filterKnipDiagnostics(result.diagnostics)).toEqual(knownKnipDiagnostics);
	});
});
