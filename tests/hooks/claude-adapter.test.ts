import fs from "node:fs";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
	parseClaudeStdin,
	renderClaudeOutput,
	runClaudeFileChangedHook,
} from "../../src/hooks/adapters/claude.js";
import { removeFixtureDirectory } from "../helpers/remove-fixture-directory.js";
import { makeStandaloneTempDir } from "../helpers/standalone-temp.js";

const { spawnSync } = vi.hoisted(() => ({ spawnSync: vi.fn() }));

vi.mock("node:child_process", async () => {
	const actual = await vi.importActual<typeof import("node:child_process")>("node:child_process");
	spawnSync.mockImplementation((...args: unknown[]) =>
		(actual.spawnSync as (...a: unknown[]) => unknown)(...args),
	);
	return { ...actual, spawnSync };
});

describe("parseClaudeStdin", () => {
	it("returns {} for empty input", () => {
		expect(parseClaudeStdin("")).toEqual({});
		expect(parseClaudeStdin("   ")).toEqual({});
	});

	it("returns {} for malformed JSON", () => {
		expect(parseClaudeStdin("not json")).toEqual({});
	});

	it("parses a PostToolUse Edit payload", () => {
		const raw = JSON.stringify({
			hook_event_name: "PostToolUse",
			tool_name: "Edit",
			tool_input: { file_path: "/abs/file.ts" },
			cwd: "/abs",
		});
		const parsed = parseClaudeStdin(raw);
		expect(parsed.tool_name).toBe("Edit");
		expect(parsed.tool_input?.file_path).toBe("/abs/file.ts");
	});
});

describe("renderClaudeOutput", () => {
	it("wraps additionalContext in the PostToolUse envelope", () => {
		const out = renderClaudeOutput('{"score":90}');
		expect(out.hookSpecificOutput.hookEventName).toBe("PostToolUse");
		expect(out.hookSpecificOutput.additionalContext).toBe('{"score":90}');
		expect(out.decision).toBeUndefined();
	});

	it("emits block decision with reason when provided", () => {
		const out = renderClaudeOutput('{"score":40}', { reason: "regressed" });
		expect(out.decision).toBe("block");
		expect(out.reason).toBe("regressed");
	});
});

describe("runClaudeFileChangedHook", () => {
	const tempDirs: string[] = [];
	let stateDir: string;
	let previousStateDir: string | undefined;

	const makeTempDir = (): string => {
		const dir = makeStandaloneTempDir("aislop-file-changed-");
		tempDirs.push(dir);
		return dir;
	};

	const run = async (payload: Record<string, unknown>) => {
		const written: string[] = [];
		const exitCode = await runClaudeFileChangedHook({
			stdin: async () => JSON.stringify({ hook_event_name: "FileChanged", ...payload }),
			write: (chunk) => written.push(chunk),
		});
		return { exitCode, stdout: written.join("") };
	};

	const baselineFiles = (): string[] =>
		fs.readdirSync(stateDir, { recursive: true }).map((entry) => String(entry));

	beforeEach(() => {
		previousStateDir = process.env.AISLOP_HOOK_STATE_DIR;
		stateDir = makeTempDir();
		process.env.AISLOP_HOOK_STATE_DIR = stateDir;
		spawnSync.mockClear();
	});

	afterEach(async () => {
		if (previousStateDir === undefined) delete process.env.AISLOP_HOOK_STATE_DIR;
		else process.env.AISLOP_HOOK_STATE_DIR = previousStateDir;
		for (const dir of tempDirs.splice(0)) await removeFixtureDirectory(dir);
	});

	it("does nothing when the hook cwd is in no project", async () => {
		const home = makeTempDir();
		const nestedRepo = path.join(home, "checkout");
		fs.mkdirSync(path.join(nestedRepo, ".git"), { recursive: true });
		const nestedFile = path.join(nestedRepo, "package.json");
		const looseFile = path.join(home, "package.json");
		fs.writeFileSync(nestedFile, "{}\n");
		fs.writeFileSync(looseFile, "{}\n");

		for (const filePath of [looseFile, nestedFile]) {
			const { exitCode, stdout } = await run({ cwd: home, file_path: filePath });

			expect(exitCode).toBe(0);
			expect(stdout).toBe("");
		}
		expect(spawnSync).not.toHaveBeenCalled();
		expect(baselineFiles()).toEqual([]);
	});

	it("does nothing when the changed file is in a nested project outside the cwd project", async () => {
		const root = makeTempDir();
		fs.mkdirSync(path.join(root, ".git"));
		const nestedRepo = path.join(root, "checkout");
		fs.mkdirSync(path.join(nestedRepo, ".git"), { recursive: true });
		const nestedFile = path.join(nestedRepo, "package.json");
		fs.writeFileSync(nestedFile, "{}\n");

		const { exitCode, stdout } = await run({ cwd: root, file_path: nestedFile });

		expect(exitCode).toBe(0);
		expect(stdout).toBe("");
		expect(spawnSync).not.toHaveBeenCalled();
		expect(baselineFiles()).toEqual([]);
	});

	it("still captures a baseline when the changed file belongs to the cwd project", async () => {
		const root = makeTempDir();
		fs.mkdirSync(path.join(root, ".git"));
		fs.writeFileSync(path.join(root, "package.json"), JSON.stringify({ name: "project" }));
		fs.writeFileSync(path.join(root, "index.ts"), "export const answer = 42;\n");

		const { exitCode, stdout } = await run({
			cwd: root,
			file_path: path.join(root, "package.json"),
		});

		expect(exitCode).toBe(0);
		expect(JSON.parse(stdout).hookSpecificOutput.additionalContext).toContain("file_changed");
		expect(baselineFiles().some((entry) => entry.endsWith("baseline.json"))).toBe(true);
	});
});
