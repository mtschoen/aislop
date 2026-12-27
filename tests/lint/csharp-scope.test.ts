import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { DEFAULT_CONFIG } from "../../src/config/defaults.js";
import { lintEngine } from "../../src/engines/lint/index.js";
import type { EngineContext, EngineResult } from "../../src/engines/types.js";
import { projectEvidenceOutput } from "../helpers/dotnet-solution-list.js";
import { removeFixtureDirectory } from "../helpers/remove-fixture-directory.js";

const { subprocess } = vi.hoisted(() => ({ subprocess: vi.fn() }));
vi.mock("../../src/utils/subprocess.js", async (importOriginal) => ({
	...(await importOriginal<typeof import("../../src/utils/subprocess.js")>()),
	runSubprocess: (await import("../helpers/dotnet-solution-list.js")).withDotnetSolutionList(
		subprocess,
	),
}));
vi.mock("../../src/utils/tooling.js", async (importOriginal) => ({
	...(await importOriginal<typeof import("../../src/utils/tooling.js")>()),
	resolveToolBinary: (name: string) => name,
	resolveBundledAnalyzerAssemblies: () => [],
	resolveBundledJbSettings: () => null,
}));

const SCOPE_REASON = "no C# source or project file in the selected scope";

const outputFlag = (arguments_: string[]): string => {
	const equals = arguments_.find((value) => value.startsWith("--output="));
	return equals ? equals.slice("--output=".length) : arguments_[arguments_.indexOf("--output") + 1];
};

const roslynatorReport = (files: string[]): string =>
	`<Roslynator>${files
		.map(
			(file) =>
				`<Diagnostic Id="IDISP001"><Message>Dispose it</Message><FilePath>${file}</FilePath><Location Line="3" Character="1" /></Diagnostic>`,
		)
		.join("")}</Roslynator>`;

const jbReport = (project: string, files: string[]): string =>
	`<Report><Issues><Project Name="${project}">${files
		.map((file) => `<Issue TypeId="CS0168" File="${file}" Line="7" Message="unused" />`)
		.join("")}</Project></Issues></Report>`;

const createProject = (root: string, directory: string, name: string) => {
	fs.mkdirSync(path.join(root, directory, "obj"), { recursive: true });
	fs.writeFileSync(path.join(root, directory, `${name}.csproj`), "<Project />");
	fs.writeFileSync(path.join(root, directory, "obj", "project.assets.json"), "{}");
};

const writeSolution = (root: string) =>
	fs.writeFileSync(
		path.join(root, "App.sln"),
		'Project("{FAE04EC0-301F-11D3-BF4B-00C04F79EFBC}") = "App", "App\\App.csproj", "{11111111-1111-1111-1111-111111111111}"\nEndProject',
	);

describe("C# lint passes under a scoped scan", () => {
	let root: string;
	let context: EngineContext;

	// The same two findings from both tools: one in Changed.cs, one in Untouched.cs.
	const fakeAnalyzers = () =>
		subprocess.mockImplementation(async (command: string, arguments_: string[]) => {
			const report =
				command === "jb"
					? jbReport("App", ["App\\Changed.cs", "App\\Untouched.cs"])
					: roslynatorReport([
							path.join(root, "App", "Changed.cs"),
							path.join(root, "App", "Untouched.cs"),
						]);
			fs.writeFileSync(outputFlag(arguments_), report);
			return { stdout: projectEvidenceOutput(command, arguments_[1]), stderr: "", exitCode: 0 };
		});

	const scoped = (...files: string[]): EngineContext => ({
		...context,
		dependencyAuditScope: "files",
		trackedArtifactFiles: files.map((file) => path.join(root, file)),
	});

	const tools = (): string[] => subprocess.mock.calls.map((call) => call[0] as string).sort();
	const reported = (result: EngineResult): string[] =>
		result.diagnostics.map((diagnostic) => `${diagnostic.rule} ${diagnostic.filePath}`).sort();
	const bothIn = (file: string) => [`dotnet/IDISP001 ${file}`, `jb/CS0168 ${file}`];

	beforeEach(() => {
		vi.resetAllMocks();
		root = fs.mkdtempSync(path.join(os.tmpdir(), "aislop-csharp-scope-"));
		createProject(root, "App", "App");
		writeSolution(root);
		const configuration = structuredClone(DEFAULT_CONFIG);
		configuration.lint.csharp = {
			projectEvaluation: true,
			roslynator: true,
			jb: true,
			jbSeverityFloor: "WARNING",
			jbExcludeTypes: [],
			msbuildProperties: [],
		};
		context = {
			rootDirectory: root,
			languages: ["csharp"],
			frameworks: [],
			installedTools: { jb: true, roslynator: true },
			config: {
				quality: configuration.quality,
				security: configuration.security,
				lint: configuration.lint,
			},
		};
		fakeAnalyzers();
		vi.spyOn(console, "error").mockImplementation(() => {});
	});
	afterEach(async () => {
		vi.restoreAllMocks();
		await removeFixtureDirectory(root);
	});

	it("starts neither pass when the scope holds no C# or project file", async () => {
		const result = await lintEngine.run(scoped("tools/build.ps1", "README.md"));

		expect(tools()).toEqual([]);
		expect(result.diagnostics).toEqual([]);
		expect(result.failed).toBeFalsy();
		expect(result.failures ?? []).toEqual([]);
		expect(result.skipReason).toBe(SCOPE_REASON);
		expect(result.executions?.map((run) => [run.tool, run.status, run.reason])).toEqual([
			["jb inspectcode", "not-selected", SCOPE_REASON],
			["roslynator", "not-selected", SCOPE_REASON],
		]);
	});

	it("still fails a missing analyzer when the scope holds no C# file", async () => {
		const result = await lintEngine.run({
			...scoped("README.md"),
			installedTools: { jb: false, roslynator: true },
		});

		expect(tools()).toEqual([]);
		expect(result.failures?.map((failure) => failure.reason)).toEqual(["jb tool missing"]);
	});

	it("drops findings from files outside the scope", async () => {
		const result = await lintEngine.run(scoped("App/Changed.cs"));

		expect(tools()).toEqual(["jb", "roslynator"]);
		expect(reported(result)).toEqual(bothIn("App/Changed.cs"));
		expect(result.failed).toBeFalsy();
	});

	it("accepts scope entries relative to the scan root", async () => {
		const result = await lintEngine.run({
			...context,
			dependencyAuditScope: "files",
			trackedArtifactFiles: [path.join("App", "Changed.cs")],
		});

		expect(reported(result)).toEqual(bothIn("App/Changed.cs"));
	});

	it.each([
		"App/App.csproj",
		"App.sln",
		"App.slnx",
		"Directory.Build.props",
		"Directory.Build.targets",
		"App/View.razor",
		"App/Window.XAML",
	])("runs the passes when only %s is in scope", async (file) => {
		const result = await lintEngine.run(scoped(file));

		expect(tools()).toEqual(["jb", "roslynator"]);
		expect(result.diagnostics).toEqual([]);
	});

	it("keeps every finding on a full scan", async () => {
		const result = await lintEngine.run({ ...context, dependencyAuditScope: "full" });

		expect(reported(result)).toEqual(
			[...bothIn("App/Changed.cs"), ...bothIn("App/Untouched.cs")].sort(),
		);
	});

	it("does not narrow the passes when git could not list the scope", async () => {
		const unknown: string[] = [];
		Object.defineProperty(unknown, Symbol.for("aislop.scopeDiscoveryFailure"), {
			value: "fatal: bad revision",
		});
		const result = await lintEngine.run({
			...context,
			dependencyAuditScope: "files",
			trackedArtifactFiles: unknown,
		});

		expect(tools()).toEqual(["jb", "roslynator"]);
		expect(result.diagnostics).toHaveLength(4);
	});

	it("applies include patterns to the findings it keeps", async () => {
		const result = await lintEngine.run({
			...scoped("App/Changed.cs", "App/Untouched.cs"),
			includePatterns: ["**/Untouched.cs"],
		});

		expect(reported(result)).toEqual(bothIn("App/Untouched.cs"));
	});

	it.runIf(process.platform === "win32")(
		"matches paths without regard to case",
		{ tags: ["OsSpecific"] },
		async () => {
			const result = await lintEngine.run(scoped("app/CHANGED.cs"));

			expect(reported(result)).toEqual(bothIn("App/Changed.cs"));
		},
	);

	it.runIf(process.platform === "linux")(
		"matches paths case-sensitively",
		{ tags: ["OsSpecific"] },
		async () => {
			const result = await lintEngine.run(scoped("App/CHANGED.cs"));

			expect(result.diagnostics).toEqual([]);
		},
	);

	it("resolves jb paths against a project target below the root", async () => {
		fs.rmSync(path.join(root, "App.sln"));
		subprocess.mockImplementation(async (command: string, arguments_: string[]) => {
			fs.writeFileSync(
				outputFlag(arguments_),
				command === "jb" ? jbReport("App", ["Changed.cs", "Untouched.cs"]) : "<Roslynator />",
			);
			return { stdout: projectEvidenceOutput(command, arguments_[1]), stderr: "", exitCode: 0 };
		});

		const result = await lintEngine.run(scoped("App/Changed.cs"));

		expect(reported(result)).toEqual(["jb/CS0168 App/Changed.cs"]);
	});

	it("leaves the C++ jb pass running without the C# analysis", async () => {
		const lint = structuredClone(DEFAULT_CONFIG.lint);
		lint.csharp = context.config.lint.csharp as typeof lint.csharp;
		lint.cpp.jb = true;
		const result = await lintEngine.run({
			...scoped("native/main.cpp"),
			languages: ["cpp", "csharp"],
			config: { ...context.config, lint },
		});

		expect(tools()).toEqual(["jb"]);
		expect(subprocess.mock.calls[0]?.[1]).not.toContain("--swea");
		expect(result.failures ?? []).toEqual([]);
	});
});
