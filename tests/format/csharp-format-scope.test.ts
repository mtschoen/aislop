import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { DEFAULT_CONFIG } from "../../src/config/defaults.js";
import { formatEngine } from "../../src/engines/format/index.js";
import type { EngineContext, EngineResult } from "../../src/engines/types.js";
import { removeFixtureDirectory } from "../helpers/remove-fixture-directory.js";

const { subprocess } = vi.hoisted(() => ({ subprocess: vi.fn() }));
vi.mock("../../src/utils/subprocess.js", async (importOriginal) => ({
	...(await importOriginal<typeof import("../../src/utils/subprocess.js")>()),
	runSubprocess: subprocess,
}));

const SCOPE_REASON = "no C# source or project file in the selected scope";

describe("dotnet format under a scoped scan", () => {
	let root: string;
	let context: EngineContext;

	// The whole-solution report: one unformatted file in scope, one outside it.
	const fakeDotnetFormat = () =>
		subprocess.mockImplementation(async (_command: string, arguments_: string[]) => {
			const report = ["Changed.cs", "Untouched.cs"].map((name) => ({
				FilePath: path.join(root, "App", name),
				FileChanges: [{ LineNumber: 1, CharNumber: 1, DiagnosticId: "WHITESPACE" }],
			}));
			fs.writeFileSync(arguments_[arguments_.indexOf("--report") + 1], JSON.stringify(report));
			return { stdout: "", stderr: "", exitCode: 2 };
		});

	const scoped = (...files: string[]): EngineContext => ({
		...context,
		dependencyAuditScope: "files",
		trackedArtifactFiles: files.map((file) => path.join(root, file)),
	});

	const reported = (result: EngineResult): string[] =>
		result.diagnostics.map((diagnostic) => diagnostic.filePath).sort();

	beforeEach(() => {
		vi.resetAllMocks();
		root = fs.mkdtempSync(path.join(os.tmpdir(), "aislop-format-scope-"));
		fs.mkdirSync(path.join(root, "App", "obj"), { recursive: true });
		fs.writeFileSync(path.join(root, "App", "App.csproj"), "<Project />");
		fs.writeFileSync(path.join(root, "App", "obj", "project.assets.json"), "{}");
		fs.writeFileSync(path.join(root, "App.sln"), "");
		const lint = structuredClone(DEFAULT_CONFIG.lint);
		lint.csharp.projectEvaluation = true;
		context = {
			rootDirectory: root,
			languages: ["csharp"],
			frameworks: [],
			installedTools: { dotnet: true },
			config: {
				quality: structuredClone(DEFAULT_CONFIG.quality),
				security: structuredClone(DEFAULT_CONFIG.security),
				lint,
			},
		};
		fakeDotnetFormat();
	});
	afterEach(async () => {
		await removeFixtureDirectory(root);
	});

	it("does not start when the scope holds no C# or project file", async () => {
		const result = await formatEngine.run(scoped("tools/build.ps1", "README.md"));

		expect(subprocess).not.toHaveBeenCalled();
		expect(result.diagnostics).toEqual([]);
		expect(result.failed).toBeFalsy();
		expect(result.skipReason).toBe(SCOPE_REASON);
	});

	it("drops findings from files outside the scope", async () => {
		const result = await formatEngine.run(scoped("App/Changed.cs"));

		expect(reported(result)).toEqual(["App/Changed.cs"]);
		expect(result.failed).toBeFalsy();
	});

	it("still verifies the workspace when only a project file is in scope", async () => {
		const result = await formatEngine.run(scoped("App/App.csproj"));

		expect(subprocess).toHaveBeenCalled();
		expect(result.diagnostics).toEqual([]);
		expect(result.failed).toBeFalsy();
	});

	it("keeps every finding on a full scan", async () => {
		const result = await formatEngine.run({ ...context, dependencyAuditScope: "full" });

		expect(reported(result)).toEqual(["App/Changed.cs", "App/Untouched.cs"]);
	});

	it("does not fail the gate selection for a cold project outside a C# scope", async () => {
		fs.rmSync(path.join(root, "App.sln"));
		fs.rmSync(path.join(root, "App", "obj"), { recursive: true });
		const gate: EngineContext = {
			...scoped("README.md"),
			config: { ...context.config, format: { csharp: { subcommands: ["style"] } } },
		};

		const result = await formatEngine.run(gate);

		expect(result.failed).toBeFalsy();
		expect(subprocess).not.toHaveBeenCalled();
	});
});
