import fs from "node:fs";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ciCommand } from "../src/commands/ci.js";
import { DEFAULT_CONFIG } from "../src/config/defaults.js";
import {
	applySkippedEngines,
	normalizeSkippedEngines,
	parseSkipEngines,
	SKIPPABLE_ENGINES,
} from "../src/engines/lint/skippable-engines.js";
import type { EngineTiming } from "../src/engines/timing.js";
import { removeFixtureDirectory } from "./helpers/remove-fixture-directory.js";
import { makeStandaloneTempDir } from "./helpers/standalone-temp.js";

const { subprocess, tools } = vi.hoisted(() => ({ subprocess: vi.fn(), tools: vi.fn() }));
vi.mock("../src/utils/subprocess.js", async (importOriginal) => ({
	...(await importOriginal<typeof import("../src/utils/subprocess.js")>()),
	runSubprocess: (await import("./helpers/dotnet-solution-list.js")).withDotnetSolutionList(
		subprocess,
	),
}));
vi.mock("../src/utils/discovery-tools.js", async (importOriginal) => ({
	...(await importOriginal<typeof import("../src/utils/discovery-tools.js")>()),
	checkInstalledTools: tools,
}));
vi.mock("../src/utils/tooling.js", async (importOriginal) => ({
	...(await importOriginal<typeof import("../src/utils/tooling.js")>()),
	resolveToolBinary: (name: string) => name,
	resolveBundledAnalyzerAssemblies: () => [],
	resolveBundledJbSettings: () => null,
}));
vi.mock("../src/telemetry/index.js", () => ({
	withCommandLifecycle: async (_metadata: unknown, action: () => Promise<unknown>) => action(),
}));

describe("--skip-engine parsing", () => {
	it("accepts comma-separated and repeated known names", () => {
		const first = parseSkipEngines("lint.csharp.jb, lint.cpp.jb");
		expect(parseSkipEngines("lint.csharp.roslynator", first)).toEqual([
			"lint.csharp.jb",
			"lint.cpp.jb",
			"lint.csharp.roslynator",
		]);
	});

	it("rejects an unknown name and lists the known ones", () => {
		expect(() => parseSkipEngines("lint.csharp.jb,lint.csharp.nope")).toThrow(
			/Unknown engine "lint\.csharp\.nope".*lint\.csharp\.jb, lint\.cpp\.jb, lint\.csharp\.roslynator/,
		);
		expect(() => parseSkipEngines("lint")).toThrow(/Unknown engine "lint"/);
	});

	it.each(["", " ", ","])("rejects an empty engine list: %j", (value) => {
		expect(() => parseSkipEngines(value)).toThrow("No engines specified for --skip-engine");
	});

	it("normalizes to sorted unique names", () => {
		expect(normalizeSkippedEngines(["lint.csharp.jb", "lint.cpp.jb", "lint.csharp.jb"])).toEqual([
			"lint.cpp.jb",
			"lint.csharp.jb",
		]);
		expect(normalizeSkippedEngines(undefined)).toEqual([]);
	});

	it("switches only the named passes off, on a copy", () => {
		const configuration = structuredClone(DEFAULT_CONFIG);
		configuration.lint.cpp.jb = true;
		const applied = applySkippedEngines(configuration, ["lint.csharp.roslynator"]);
		expect(applied.lint.csharp).toMatchObject({ jb: true, roslynator: false });
		expect(applied.lint.cpp.jb).toBe(true);
		expect(configuration.lint.csharp.roslynator).toBe(true);
		expect(applySkippedEngines(configuration, [])).toBe(configuration);
		const everything = applySkippedEngines(configuration, [...SKIPPABLE_ENGINES]);
		expect(everything.lint.csharp).toMatchObject({ jb: false, roslynator: false });
		expect(everything.lint.cpp.jb).toBe(false);
	});
});

const JB_REPORT = [
	"<Report>",
	'<IssueTypes><IssueType Id="UnusedMember.Global" Category="Redundancies" Severity="WARNING" /></IssueTypes>',
	'<Issues><Project Name="One"><Issue TypeId="UnusedMember.Global" File="One\\Code.cs" Line="1" Message="unused" /></Project>',
	'<Project Name="Two"></Project></Issues>',
	"</Report>",
].join("");
const SECRET = 'export const api_key = "abcdefghijklmnopqrstuvwxyz0";\n';

const outputFlag = (arguments_: string[]): string => {
	const equals = arguments_.find((value) => value.startsWith("--output="));
	return equals ? equals.slice("--output=".length) : arguments_[arguments_.indexOf("--output") + 1];
};

interface Execution {
	tool: string;
	status: string;
	reason?: string;
	elapsed?: number;
}
interface Report {
	score: number;
	label: string;
	diagnostics: { rule: string; engine: string; filePath: string }[];
	findingAssessment: unknown;
	skippedByRequest?: string[];
	summary: { elapsed?: string };
	engines: Record<
		string,
		{ issues: number; elapsed?: number; executions?: Execution[]; timing?: EngineTiming }
	>;
}

// Compare findings and execution records independently of timing for passes that ran.
const withoutTimings = (report: Report): Report => {
	const copy = structuredClone(report);
	delete copy.summary.elapsed;
	for (const engine of Object.values(copy.engines)) {
		delete engine.elapsed;
		delete engine.timing;
		for (const execution of engine.executions ?? []) delete execution.elapsed;
	}
	return copy;
};

describe("--skip-engine at the CI boundary", () => {
	let root: string;
	let configuration: typeof DEFAULT_CONFIG;
	let messages: string[];
	let stderr: string[];

	const run = async (skipEngines?: string[]) => {
		messages.length = 0;
		stderr.length = 0;
		const { exitCode } = await ciCommand(root, configuration, { skipEngines });
		return { exitCode, report: JSON.parse(messages.at(-1)!) as Report, stderr: stderr.join("") };
	};

	beforeEach(() => {
		vi.resetAllMocks();
		root = makeStandaloneTempDir("aislop-skip-engine-");
		const project = (name: string) =>
			`Project("{FAE04EC0-301F-11D3-BF4B-00C04F79EFBC}") = "${name}", "${name}\\${name}.csproj", "{${name === "One" ? "1" : "2"}1111111-1111-1111-1111-111111111111}"\nEndProject`;
		fs.writeFileSync(path.join(root, "App.sln"), [project("One"), project("Two")].join("\n"));
		for (const name of ["One", "Two"]) {
			fs.mkdirSync(path.join(root, name, "obj"), { recursive: true });
			fs.writeFileSync(path.join(root, name, `${name}.csproj`), "<Project />");
			fs.writeFileSync(path.join(root, name, "obj", "project.assets.json"), "{}");
			fs.writeFileSync(path.join(root, name, "Code.cs"), "public class Code {}\n");
		}
		configuration = structuredClone(DEFAULT_CONFIG);
		configuration.engines = {
			format: false,
			lint: true,
			"code-quality": false,
			"ai-slop": false,
			architecture: false,
			security: true,
		};
		configuration.security.audit = false;
		configuration.lint.csharp = {
			projectEvaluation: true,
			roslynator: true,
			jb: true,
			jbSeverityFloor: "WARNING",
			jbExcludeTypes: [],
			msbuildProperties: [],
		};
		configuration.ci.failBelow = 0;
		tools.mockResolvedValue({ roslynator: true, jb: true });
		subprocess.mockImplementation(async (command: string, arguments_: string[]) => {
			if (command !== "jb" && command !== "roslynator") {
				return { stdout: "", stderr: "", exitCode: 0 };
			}
			fs.writeFileSync(outputFlag(arguments_), command === "jb" ? JB_REPORT : "<Roslynator />");
			const { projectEvidenceOutput } = await import("./helpers/dotnet-solution-list.js");
			return { stdout: projectEvidenceOutput(command, arguments_[1]), stderr: "", exitCode: 0 };
		});
		messages = [];
		stderr = [];
		vi.spyOn(console, "log").mockImplementation((message) => {
			messages.push(String(message));
		});
		vi.spyOn(console, "error").mockImplementation(() => {});
		vi.spyOn(process.stderr, "write").mockImplementation((chunk) => {
			stderr.push(String(chunk));
			return true;
		});
		vi.spyOn(process.stdout, "write").mockImplementation(() => true);
	});
	afterEach(async () => {
		vi.restoreAllMocks();
		await removeFixtureDirectory(root);
	});

	it("differs from a full run only by the skipped engine's findings and its skipped marker", async () => {
		const full = await run();
		const skipped = await run(["lint.csharp.jb"]);

		expect(full.report.diagnostics.map((d) => d.rule)).toEqual(["jb/UnusedMember.Global"]);
		expect(skipped.report.diagnostics).toEqual([]);
		expect(full.report.skippedByRequest).toBeUndefined();
		expect(skipped.report.skippedByRequest).toEqual(["lint.csharp.jb"]);
		expect(skipped.stderr).toContain("Scan partial by request; skipped lint.csharp.jb");
		expect(full.stderr).not.toContain("partial by request");
		expect(full.report.engines.lint.timing?.msbuildPasses.map((pass) => pass.label).sort()).toEqual(
			["jb inspectcode (App.sln)", "roslynator (App.sln)"],
		);
		expect(skipped.report.engines.lint.timing?.msbuildPasses.map((pass) => pass.label)).toEqual([
			"roslynator (App.sln)",
		]);

		const jbMarker = skipped.report.engines.lint.executions!.find(
			(execution) => execution.tool === "jb inspectcode",
		);
		expect(jbMarker).toMatchObject({
			status: "skipped-by-request",
			reason: "skipped by request (--skip-engine lint.csharp.jb)",
			analyzedProjects: [],
		});

		// Rebuild the full report from the skipped one: the same fixture differs in nothing else.
		const expected = withoutTimings(full.report);
		const actual = withoutTimings(skipped.report);
		expect(actual.engines.lint.executions!.find((e) => e.tool === "roslynator")).toEqual(
			expected.engines.lint.executions!.find((e) => e.tool === "roslynator"),
		);
		expect({
			...actual,
			skippedByRequest: undefined,
			diagnostics: expected.diagnostics,
			findingAssessment: expected.findingAssessment,
			score: expected.score,
			label: expected.label,
			summary: expected.summary,
			engines: {
				...actual.engines,
				lint: {
					...actual.engines.lint,
					issues: expected.engines.lint.issues,
					executions: expected.engines.lint.executions,
				},
			},
		}).toEqual({ ...expected, skippedByRequest: undefined });
	});

	it("never runs a skipped tool and still runs the others", async () => {
		await run(["lint.csharp.jb"]);
		const commands = subprocess.mock.calls.map((call) => call[0]);
		expect(commands).toContain("roslynator");
		expect(commands).not.toContain("jb");
	});

	it("still fails ci on a retained engine's finding", async () => {
		fs.writeFileSync(path.join(root, "Secret.ts"), SECRET);
		const clean = await run(["lint.csharp.jb", "lint.csharp.roslynator", "lint.cpp.jb"]);
		expect(clean.exitCode).toBe(1);
		expect(clean.report.skippedByRequest).toEqual([
			"lint.cpp.jb",
			"lint.csharp.jb",
			"lint.csharp.roslynator",
		]);
		expect(clean.report.diagnostics.some((d) => d.engine === "security")).toBe(true);
		expect(subprocess.mock.calls.map((call) => call[0])).not.toContain("jb");
		expect(subprocess.mock.calls.map((call) => call[0])).not.toContain("roslynator");
	});

	it("scores and gates on the engines that ran: a skipped jb finding cannot fail the run, a retained one can", async () => {
		configuration.ci.failBelow = 100;
		const full = await run();
		expect(full.exitCode).toBe(1);
		expect(full.report.score).toBeLessThan(100);
		const skipped = await run(["lint.csharp.jb"]);
		expect(skipped.exitCode).toBe(0);
		expect(skipped.report.score).toBe(100);
		expect((await run(["lint.csharp.roslynator"])).exitCode).toBe(1);
	});

	it("drops C++ jb findings while retaining C# jb findings", async () => {
		fs.writeFileSync(path.join(root, "Native.cpp"), "int main() { return 0; }\n");
		configuration.lint.cpp = { ...configuration.lint.cpp, jb: true };
		const reportWithCpp = JB_REPORT.replace(
			'<Project Name="Two"></Project>',
			'<Project Name="Two"><Issue TypeId="CppUnusedMember.Global" File="Native.cpp" Line="1" Message="unused" /></Project>',
		);
		subprocess.mockImplementation(async (command: string, arguments_: string[]) => {
			if (command !== "jb" && command !== "roslynator") {
				return { stdout: "", stderr: "", exitCode: 0 };
			}
			fs.writeFileSync(outputFlag(arguments_), command === "jb" ? reportWithCpp : "<Roslynator />");
			const { projectEvidenceOutput } = await import("./helpers/dotnet-solution-list.js");
			return { stdout: projectEvidenceOutput(command, arguments_[1]), stderr: "", exitCode: 0 };
		});

		const full = await run();
		const skipped = await run(["lint.cpp.jb"]);

		expect(full.report.diagnostics.map((d) => d.filePath).sort()).toEqual([
			"Native.cpp",
			"One/Code.cs",
		]);
		expect(skipped.report.diagnostics.map((d) => d.filePath)).toEqual(["One/Code.cs"]);
		expect(skipped.report.skippedByRequest).toEqual(["lint.cpp.jb"]);
	});

	it("reports a skip request that matches no pass in this project", async () => {
		const { report } = await run(["lint.cpp.jb"]);
		expect(report.skippedByRequest).toEqual(["lint.cpp.jb"]);
		expect(report.engines.lint.executions!.map((e) => e.status)).toEqual(["ran", "ran"]);
	});

	it("is deterministic: the same flag gives the same report", async () => {
		const first = withoutTimings((await run(["lint.csharp.roslynator", "lint.csharp.jb"])).report);
		const second = withoutTimings((await run(["lint.csharp.jb", "lint.csharp.roslynator"])).report);
		expect(second).toEqual(first);
	});

	it("keeps skipped-by-request distinct from not-selected", async () => {
		configuration.lint.csharp.roslynator = false;
		const { report } = await run(["lint.csharp.jb"]);
		const byTool = Object.fromEntries(
			report.engines.lint.executions!.map((e) => [e.tool, e.status]),
		);
		expect(byTool).toEqual({ "jb inspectcode": "skipped-by-request", roslynator: "not-selected" });
	});
});
