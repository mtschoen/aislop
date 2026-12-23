import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { DEFAULT_CONFIG } from "../src/config/defaults.js";
import { removeFixtureDirectory } from "./helpers/remove-fixture-directory.js";

const { getStagedFiles } = vi.hoisted(() => ({ getStagedFiles: vi.fn() }));
vi.mock("../src/utils/git.js", async (importOriginal) => ({
	...(await importOriginal<typeof import("../src/utils/git.js")>()),
	getStagedFiles,
}));
vi.mock("../src/utils/discovery-tools.js", async (importOriginal) => ({
	...(await importOriginal<typeof import("../src/utils/discovery-tools.js")>()),
	checkInstalledTools: async () => ({}),
}));

const { prepareScan } = await import("../src/commands/scan-pipeline.js");

describe("languages of a staged C# project-file change", () => {
	let root: string;

	const write = (relativePath: string, content = ""): string => {
		const filePath = path.join(root, relativePath);
		fs.mkdirSync(path.dirname(filePath), { recursive: true });
		fs.writeFileSync(filePath, content, "utf-8");
		return filePath;
	};

	const stagedLanguages = async (...files: string[]) => {
		getStagedFiles.mockReturnValue(files.map((file) => path.join(root, file)));
		const prepared = await prepareScan(root, structuredClone(DEFAULT_CONFIG), { kind: "staged" });
		return [...prepared.projectInfo.languages].sort();
	};

	beforeEach(() => {
		root = fs.mkdtempSync(path.join(os.tmpdir(), "aislop-csharp-project-scope-"));
		write("src/App/App.csproj", "<Project />");
		write("src/App/Program.cs", "class Program {}\n");
		write("src/App/View.razor");
		write("Directory.Build.props", "<Project />");
		write("tool.ts", "export const tool = true;\n");
	});
	afterEach(async () => {
		await removeFixtureDirectory(root);
	});

	it.each(["src/App/App.csproj", "Directory.Build.props", "src/App/View.razor"])(
		"includes C# when %s is staged beside another language",
		async (file) => {
			expect(await stagedLanguages(file, "tool.ts")).toEqual(["csharp", "typescript"]);
		},
	);

	it("includes C# for a project file alone in a project below the root", async () => {
		expect(await stagedLanguages("src/App/App.csproj")).toEqual(["csharp"]);
	});

	it("leaves C# out when no C# input is staged", async () => {
		expect(await stagedLanguages("tool.ts")).toEqual(["typescript"]);
	});

	it("leaves C# out when the project holds no C# source", async () => {
		fs.rmSync(path.join(root, "src"), { recursive: true });
		expect(await stagedLanguages("Directory.Build.props", "tool.ts")).toEqual(["typescript"]);
	});
});
