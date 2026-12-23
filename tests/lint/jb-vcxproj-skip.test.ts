import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { JbTargetRequest } from "../../src/engines/lint/jb-target.js";
import { withVcxprojSkip } from "../../src/engines/lint/jb-vcxproj-skip.js";
import type { EngineContext } from "../../src/engines/types.js";
import { removeFixtureDirectory } from "../helpers/remove-fixture-directory.js";

const CSHARP_TYPE = "FAE04EC0-301F-11D3-BF4B-00C04F79EFBC";
const CPP_TYPE = "8BC9CEB8-8B4A-11D0-8D11-00A0C91BC942";
const FOLDER_TYPE = "2150E333-8FDC-42A3-9474-1A3956D46DE8";
const APP_GUID = "{11111111-1111-1111-1111-111111111111}";
const NATIVE_GUID = "{22222222-2222-2222-2222-222222222222}";
const FOLDER_GUID = "{33333333-3333-3333-3333-333333333333}";

const SOLUTION = [
	"",
	"Microsoft Visual Studio Solution File, Format Version 12.00",
	`Project("{${CSHARP_TYPE}}") = "App", "App\\App.csproj", "${APP_GUID}"`,
	"EndProject",
	`Project("{${CPP_TYPE}}") = "Native", "Native\\Native.vcxproj", "${NATIVE_GUID}"`,
	"\tProjectSection(ProjectDependencies) = postProject",
	`\t\t${APP_GUID} = ${APP_GUID}`,
	"\tEndProjectSection",
	"EndProject",
	`Project("{${FOLDER_TYPE}}") = "native-group", "native-group", "${FOLDER_GUID}"`,
	"EndProject",
	"Global",
	"\tGlobalSection(ProjectConfigurationPlatforms) = postSolution",
	`\t\t${APP_GUID}.Debug|x64.ActiveCfg = Debug|x64`,
	`\t\t${NATIVE_GUID}.Debug|x64.ActiveCfg = Debug|x64`,
	`\t\t${NATIVE_GUID}.Debug|x64.Build.0 = Debug|x64`,
	"\tEndGlobalSection",
	"\tGlobalSection(NestedProjects) = preSolution",
	`\t\t${NATIVE_GUID} = ${FOLDER_GUID}`,
	"\tEndGlobalSection",
	"EndGlobal",
	"",
].join("\r\n");

const contextFor = (rootDirectory: string, cppJb: boolean | undefined): EngineContext => ({
	rootDirectory,
	languages: ["csharp", "cpp"],
	frameworks: [],
	installedTools: { jb: true },
	config: {
		quality: { maxFunctionLoc: 80, maxFileLoc: 400, maxNesting: 5, maxParams: 6 },
		security: { audit: false, auditTimeout: 0 },
		lint: {
			typecheck: false,
			expoDoctor: false,
			...(cppJb === undefined
				? {}
				: {
						cpp: {
							cppcheck: true,
							clangTidy: true,
							cppcheckEnable: "warning",
							jb: cppJb,
							jbSeverityFloor: "WARNING",
							jbExcludeTypes: [],
						},
					}),
		},
	} as EngineContext["config"],
});

describe("withVcxprojSkip", () => {
	let root: string;
	let seenTargets: string[];
	let seenContent: string[];
	let seenSettings: (string | undefined)[];
	const analyze = vi.fn(async (_context: EngineContext, request: JbTargetRequest) => {
		seenTargets.push(request.target);
		seenContent.push(fs.readFileSync(request.target, "utf-8"));
		const settingsPath = `${request.target}.DotSettings`;
		seenSettings.push(
			fs.existsSync(settingsPath) ? fs.readFileSync(settingsPath, "utf-8") : undefined,
		);
		return { diagnostics: [], failures: [], stdout: "" };
	});
	const requestFor = (target: string) => ({ target, includeCsharp: true }) as JbTargetRequest;
	const leftovers = () =>
		fs.readdirSync(root).filter((name) => !["App.sln", "App.sln.DotSettings"].includes(name));

	beforeEach(() => {
		root = fs.mkdtempSync(path.join(os.tmpdir(), "aislop-vcxproj-skip-"));
		seenTargets = [];
		seenContent = [];
		seenSettings = [];
		analyze.mockClear();
		fs.writeFileSync(path.join(root, "App.sln"), SOLUTION);
	});
	afterEach(() => removeFixtureDirectory(root));

	const target = () => path.join(root, "App.sln");

	it("passes the original solution through when the C++ targets are present", async () => {
		const run = withVcxprojSkip(analyze, () => true);
		const result = await run(contextFor(root, false), requestFor(target()), {} as never);
		expect(seenTargets).toEqual([target()]);
		expect(result.diagnostics).toEqual([]);
	});

	it("passes the original solution through when C++ targets are missing but C++ jb is on", async () => {
		const run = withVcxprojSkip(analyze, () => false);
		await run(contextFor(root, true), requestFor(target()), {} as never);
		expect(seenTargets).toEqual([target()]);
	});

	it.each([
		{ encoding: "utf8", cppJb: false },
		{ encoding: "utf8", cppJb: undefined },
		{ encoding: "utf16le", cppJb: false },
	] as const)(
		"filters the vcxproj with $encoding input and C++ jb set to $cppJb",
		async ({ encoding, cppJb }) => {
			if (encoding === "utf16le") fs.writeFileSync(target(), `\uFEFF${SOLUTION}`, encoding);
			const settings = "<wpf:ResourceDictionary>team settings</wpf:ResourceDictionary>";
			fs.writeFileSync(`${target()}.DotSettings`, settings);
			const run = withVcxprojSkip(analyze, () => false);
			await run(contextFor(root, cppJb), requestFor(target()), {} as never);
			expect(seenTargets).toHaveLength(1);
			expect(seenTargets[0]).not.toBe(target());
			expect(path.dirname(seenTargets[0])).toBe(root);
			expect(path.extname(seenTargets[0])).toBe(".sln");
			const content = seenContent[0];
			expect(content).toContain("App.csproj");
			expect(content).toContain("native-group");
			expect(content).not.toContain("Native.vcxproj");
			expect(content).not.toContain(NATIVE_GUID);
			expect(content).toContain(`${APP_GUID}.Debug|x64.ActiveCfg`);
			expect(content).toContain("\r\n");
			expect(seenSettings).toEqual([settings]);
			expect(leftovers()).toEqual([]);
		},
	);

	it("reports an info diagnostic naming each skipped project", async () => {
		const run = withVcxprojSkip(analyze, () => false);
		const result = await run(contextFor(root, false), requestFor(target()), {} as never);
		expect(result.diagnostics).toHaveLength(1);
		const notice = result.diagnostics[0];
		expect(notice.severity).toBe("info");
		expect(notice.rule).toBe("jb/vcxproj-skipped");
		expect(notice.filePath).toBe("App.sln");
		expect(notice.message).toContain("Native/Native.vcxproj");
		expect(result.failures).toEqual([]);
	});

	it("fails closed when filtering leaves no projects", async () => {
		fs.writeFileSync(
			target(),
			[
				`Project("{${CPP_TYPE}}") = "Native", "Native.vcxproj", "${NATIVE_GUID}"`,
				"EndProject",
				"",
			].join("\n"),
		);
		const run = withVcxprojSkip(analyze, () => false);
		const result = await run(contextFor(root, false), requestFor(target()), {} as never);
		expect(analyze).not.toHaveBeenCalled();
		expect(result.failures).toHaveLength(1);
		expect(result.failures[0].reason).toContain("no projects");
		expect(leftovers()).toEqual([]);
	});

	it.each(["before", "after"])("fails closed rather than dropping a %s hook", async (phase) => {
		const hook = `${phase}.App.sln.targets`;
		fs.writeFileSync(path.join(root, hook), "<Project />");
		const run = withVcxprojSkip(analyze, () => false);
		const result = await run(contextFor(root, false), requestFor(target()), {} as never);
		expect(analyze).not.toHaveBeenCalled();
		expect(result.failures).toEqual([
			expect.objectContaining({ target: "App.sln", reason: expect.stringContaining(hook) }),
		]);
		expect(leftovers()).toEqual([hook]);
	});

	it.each([
		[
			"invalid project line",
			Buffer.from(`Project("{${CPP_TYPE}}") = broken.vcxproj\nEndProject\n`),
			"unrecognized project line",
		],
		[
			"truncated UTF-16",
			Buffer.from([0xff, 0xfe, 0x41]),
			"unsupported or invalid solution encoding",
		],
	] as const)(
		"fails closed when the solution cannot be parsed: %s",
		async (_name, content, reason) => {
			fs.writeFileSync(target(), content);
			const run = withVcxprojSkip(analyze, () => false);
			const result = await run(contextFor(root, false), requestFor(target()), {} as never);
			expect(analyze).not.toHaveBeenCalled();
			expect(result.failures[0].reason).toContain(reason);
		},
	);

	it("fails closed when a project block is never closed", async () => {
		fs.writeFileSync(target(), `Project("{${CPP_TYPE}}") = "N", "N.vcxproj", "${NATIVE_GUID}"\n`);
		const run = withVcxprojSkip(analyze, () => false);
		const result = await run(contextFor(root, false), requestFor(target()), {} as never);
		expect(analyze).not.toHaveBeenCalled();
		expect(result.failures).toHaveLength(1);
	});

	it("fails closed when the temporary solution cannot be written", async () => {
		const original = fs.writeFileSync;
		vi.spyOn(fs, "writeFileSync").mockImplementation(((file: fs.PathOrFileDescriptor, ...rest) => {
			if (String(file).includes("aislop-nocpp")) throw new Error("EACCES: read-only directory");
			return (original as (...arguments_: unknown[]) => void)(file, ...rest);
		}) as typeof fs.writeFileSync);
		try {
			const run = withVcxprojSkip(analyze, () => false);
			const result = await run(contextFor(root, false), requestFor(target()), {} as never);
			expect(analyze).not.toHaveBeenCalled();
			expect(result.failures[0].reason).toContain("EACCES");
		} finally {
			vi.restoreAllMocks();
		}
	});

	it("cleans up the temporary solution when the settings copy fails", async () => {
		fs.writeFileSync(`${target()}.DotSettings`, "team settings");
		vi.spyOn(fs, "copyFileSync").mockImplementation(() => {
			throw new Error("EACCES: settings copy failed");
		});
		try {
			const run = withVcxprojSkip(analyze, () => false);
			const result = await run(contextFor(root, false), requestFor(target()), {} as never);
			expect(analyze).not.toHaveBeenCalled();
			expect(result.failures[0].reason).toContain("settings copy failed");
			expect(leftovers()).toEqual([]);
		} finally {
			vi.restoreAllMocks();
		}
	});

	it("deletes the temporary solution when the inner run throws", async () => {
		const throwing = vi.fn(async () => {
			throw new Error("jb exploded");
		});
		const run = withVcxprojSkip(throwing, () => false);
		await expect(run(contextFor(root, false), requestFor(target()), {} as never)).rejects.toThrow(
			"jb exploded",
		);
		expect(leftovers()).toEqual([]);
	});

	it("reports the original solution as the target of an inspection failure", async () => {
		const run = withVcxprojSkip(
			async (_context, request) => ({
				diagnostics: [],
				failures: [
					{ tool: "jb inspectcode", target: path.basename(request.target), reason: "jb failed" },
				],
			}),
			() => false,
		);
		const result = await run(contextFor(root, false), requestFor(target()), {} as never);
		expect(result.failures).toEqual([
			{ tool: "jb inspectcode", target: "App.sln", reason: "jb failed" },
		]);
		expect(leftovers()).toEqual([]);
	});

	it("passes a solution without vcxproj entries through untouched", async () => {
		fs.writeFileSync(
			target(),
			`Project("{${CSHARP_TYPE}}") = "App", "App.csproj", "${APP_GUID}"\nEndProject\n`,
		);
		const run = withVcxprojSkip(analyze, () => false);
		const result = await run(contextFor(root, false), requestFor(target()), {} as never);
		expect(seenTargets).toEqual([target()]);
		expect(result.diagnostics).toEqual([]);
	});

	it("passes a solution with an unusual project identifier through when no vcxproj exists", async () => {
		fs.writeFileSync(
			target(),
			`Project("{${CSHARP_TYPE}}") = "App", "App.csproj", "{App}"\nEndProject\n`,
		);
		const run = withVcxprojSkip(analyze, () => false);
		const result = await run(contextFor(root, false), requestFor(target()), {} as never);
		expect(seenTargets).toEqual([target()]);
		expect(result.failures).toEqual([]);
	});

	it("passes a project target (not a solution) through untouched", async () => {
		const project = path.join(root, "App.csproj");
		fs.writeFileSync(project, "");
		const run = withVcxprojSkip(analyze, () => false);
		await run(contextFor(root, false), requestFor(project), {} as never);
		expect(seenTargets).toEqual([project]);
	});

	it("fails closed on a .slnx that lists a vcxproj, and passes one that does not", async () => {
		const slnx = path.join(root, "App.slnx");
		fs.writeFileSync(slnx, '<Solution><Project Path="Native/Native.vcxproj" /></Solution>');
		const run = withVcxprojSkip(analyze, () => false);
		const failed = await run(contextFor(root, false), requestFor(slnx), {} as never);
		expect(analyze).not.toHaveBeenCalled();
		expect(failed.failures[0].reason).toContain(".slnx");
		fs.writeFileSync(slnx, '<Solution><Project Path="App/App.csproj" /></Solution>');
		await run(contextFor(root, false), requestFor(slnx), {} as never);
		expect(seenTargets).toEqual([slnx]);
	});

	it("drops dependency entries that name a removed project from a kept project", async () => {
		fs.writeFileSync(
			target(),
			[
				`Project("{${CSHARP_TYPE}}") = "App", "App.csproj", "${APP_GUID}"`,
				"\tProjectSection(ProjectDependencies) = postProject",
				`\t\t${NATIVE_GUID} = ${NATIVE_GUID}`,
				"\tEndProjectSection",
				"EndProject",
				`Project("{${CPP_TYPE}}") = "Native", "Native.vcxproj", "${NATIVE_GUID}"`,
				"EndProject",
				"",
			].join("\n"),
		);
		const run = withVcxprojSkip(analyze, () => false);
		await run(contextFor(root, false), requestFor(target()), {} as never);
		expect(seenContent[0]).toContain("App.csproj");
		expect(seenContent[0]).not.toContain(NATIVE_GUID);
		expect(seenContent[0]).toContain("EndProjectSection");
	});
});
