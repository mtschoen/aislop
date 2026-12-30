import type { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { launchAgent, printPrompt } from "../src/commands/fix-code.js";
import type { Diagnostic } from "../src/engines/types.js";
import { log } from "../src/ui/logger.js";
import { removeFixtureDirectory } from "./helpers/remove-fixture-directory.js";

const { spawnSyncMock } = vi.hoisted(() => ({ spawnSyncMock: vi.fn<typeof spawnSync>() }));

vi.mock("node:child_process", async (importOriginal) => {
	const actual = await importOriginal<typeof import("node:child_process")>();
	return { ...actual, default: { ...actual, spawnSync: spawnSyncMock }, spawnSync: spawnSyncMock };
});

// ─── Helpers ──────────────────────────────────────────────────────────────────

let tmpDir: string;

beforeEach(() => {
	spawnSyncMock.mockReset().mockImplementation((command) => {
		throw new Error(`Unexpected spawnSync call: ${command}`);
	});
	tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "aislop-fix-code-test-"));
});

afterEach(async () => {
	vi.restoreAllMocks();
	await removeFixtureDirectory(tmpDir);
});

const makeDiagnostic = (overrides: Partial<Diagnostic> = {}): Diagnostic => ({
	filePath: "src/index.ts",
	engine: "code-quality",
	rule: "complexity/file-too-large",
	severity: "warning",
	message: "File has 500 lines (max: 400)",
	help: "Consider splitting this file into smaller modules",
	line: 0,
	column: 0,
	category: "Complexity",
	fixable: false,
	...overrides,
});

// ─── printPrompt ──────────────────────────────────────────────────────────────

describe("printPrompt", () => {
	it("prints nothing when there are no diagnostics", () => {
		const logs: string[] = [];
		const origWrite = process.stdout.write.bind(process.stdout);
		process.stdout.write = (chunk: unknown) => {
			logs.push(String(chunk));
			return true;
		};
		try {
			printPrompt(tmpDir, [], 100);
		} finally {
			process.stdout.write = origWrite;
		}
		// Should not output any prompt content
		expect(logs.join("")).not.toContain("Fix the following");
	});

	it("outputs raw prompt when stdout is not a TTY (piped)", () => {
		const origIsTTY = process.stdout.isTTY;
		const chunks: string[] = [];
		const origWrite = process.stdout.write.bind(process.stdout);

		Object.defineProperty(process.stdout, "isTTY", { value: false, configurable: true });
		process.stdout.write = (chunk: unknown) => {
			chunks.push(String(chunk));
			return true;
		};

		try {
			printPrompt(tmpDir, [makeDiagnostic()], 85);
		} finally {
			Object.defineProperty(process.stdout, "isTTY", {
				value: origIsTTY,
				configurable: true,
			});
			process.stdout.write = origWrite;
		}

		const output = chunks.join("");
		expect(output).toContain("Fix the following 1 code quality issue");
		expect(output).toContain("score: 85/100");
		expect(output).toContain("complexity/file-too-large");
		expect(output).toContain("aislop scan");
	});

	it("includes code snippets when line number is provided", () => {
		const filePath = path.join(tmpDir, "src", "big.ts");
		fs.mkdirSync(path.join(tmpDir, "src"), { recursive: true });
		fs.writeFileSync(
			filePath,
			Array.from({ length: 20 }, (_, i) => `const line${i} = ${i};`).join("\n"),
		);

		const origIsTTY = process.stdout.isTTY;
		const chunks: string[] = [];
		const origWrite = process.stdout.write.bind(process.stdout);

		Object.defineProperty(process.stdout, "isTTY", { value: false, configurable: true });
		process.stdout.write = (chunk: unknown) => {
			chunks.push(String(chunk));
			return true;
		};

		try {
			printPrompt(
				tmpDir,
				[makeDiagnostic({ filePath: "src/big.ts", line: 10, message: "Function too long" })],
				70,
			);
		} finally {
			Object.defineProperty(process.stdout, "isTTY", {
				value: origIsTTY,
				configurable: true,
			});
			process.stdout.write = origWrite;
		}

		const output = chunks.join("");
		expect(output).toContain("->");
		expect(output).toContain("line10");
	});

	it("groups diagnostics by file and sorts errors first", () => {
		const origIsTTY = process.stdout.isTTY;
		const chunks: string[] = [];
		const origWrite = process.stdout.write.bind(process.stdout);

		Object.defineProperty(process.stdout, "isTTY", { value: false, configurable: true });
		process.stdout.write = (chunk: unknown) => {
			chunks.push(String(chunk));
			return true;
		};

		try {
			printPrompt(
				tmpDir,
				[
					makeDiagnostic({ filePath: "a.ts", severity: "warning", message: "warn in a" }),
					makeDiagnostic({ filePath: "b.ts", severity: "error", message: "error in b" }),
					makeDiagnostic({ filePath: "a.ts", severity: "warning", message: "warn2 in a" }),
				],
				50,
			);
		} finally {
			Object.defineProperty(process.stdout, "isTTY", {
				value: origIsTTY,
				configurable: true,
			});
			process.stdout.write = origWrite;
		}

		const output = chunks.join("");
		// b.ts (has error) should appear before a.ts (only warnings)
		const bPos = output.indexOf("## b.ts");
		const aPos = output.indexOf("## a.ts");
		expect(bPos).toBeLessThan(aPos);
		expect(output).toContain("3 code quality issues");
	});
});

// ─── launchAgent ──────────────────────────────────────────────────────────────

describe("launchAgent", () => {
	beforeEach(() => {
		vi.spyOn(log, "error").mockImplementation(() => undefined);
		vi.spyOn(log, "muted").mockImplementation(() => undefined);
		vi.spyOn(log, "success").mockImplementation(() => undefined);
		vi.spyOn(log, "raw").mockImplementation(() => undefined);
	});

	it("reports no issues when diagnostics are empty", () => {
		launchAgent("claude", tmpDir, [], 100);

		expect(log.success).toHaveBeenCalledWith("No remaining issues - nothing to hand off.");
		expect(spawnSyncMock).not.toHaveBeenCalled();
	});

	it("reports error for unknown agent name", () => {
		launchAgent("nonexistent-agent", tmpDir, [makeDiagnostic()], 50);

		expect(log.error).toHaveBeenCalledWith("Unknown agent: nonexistent-agent");
		expect(log.muted).toHaveBeenCalledWith(expect.stringContaining("Supported:"));
		expect(spawnSyncMock).not.toHaveBeenCalled();
	});

	it("reports error when agent binary is not installed (#331)", () => {
		spawnSyncMock.mockReturnValueOnce({
			pid: 0,
			output: [],
			stdout: "",
			stderr: "",
			status: 1,
			signal: null,
		});

		launchAgent("kimi", tmpDir, [makeDiagnostic()], 50);

		expect(spawnSyncMock).toHaveBeenCalledExactlyOnceWith(
			process.platform === "win32" ? "where" : "which",
			["kimi"],
			{ encoding: "utf-8" },
		);
		expect(spawnSyncMock.mock.calls.some(([command]) => command === "kimi")).toBe(false);
		expect(log.error).toHaveBeenCalledWith("kimi is not installed or not in PATH.");
		expect(log.muted).toHaveBeenCalledWith(expect.stringContaining("fix -p"));
		expect(log.raw).not.toHaveBeenCalled();
	});
});
