import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
	handleAislopBaseline,
	handleAislopFix,
	handleAislopScan,
	handleAislopWhy,
} from "../src/mcp/tools.js";
import * as subprocess from "../src/utils/subprocess.js";
import * as tooling from "../src/utils/tooling.js";
import { removeFixtureDirectory } from "./helpers/remove-fixture-directory.js";

let tmpDir: string;

const writeFile = (relative: string, content: string): void => {
	const absolute = path.join(tmpDir, relative);
	fs.mkdirSync(path.dirname(absolute), { recursive: true });
	fs.writeFileSync(absolute, content);
};

// Stands in for the server's cwd without moving the test process into the fixture: a
// timed-out test never gets back out, and Windows cannot remove a process's own cwd.
const withCwd = async <T>(cwd: string, fn: () => Promise<T> | T): Promise<T> => {
	const spy = vi.spyOn(process, "cwd").mockReturnValue(cwd);
	try {
		return await fn();
	} finally {
		spy.mockRestore();
	}
};

beforeEach(() => {
	tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "aislop-mcp-tools-"));
});

afterEach(async () => {
	vi.restoreAllMocks();
	vi.unstubAllEnvs();
	await removeFixtureDirectory(tmpDir);
});

describe("aislop_scan tool", () => {
	it.each([
		{ name: "F4-2 fallback available", audit: true, security: true, exitCode: 0, calls: 2 },
		{ name: "F4-2 fallback failed", audit: true, security: true, exitCode: 1, calls: 1 },
		{ name: "audit disabled", audit: false, security: true, exitCode: 0, calls: 0 },
		{ name: "security disabled", audit: true, security: false, exitCode: 0, calls: 0 },
	])("honors Rust discovery configuration: $name", async ({ audit, security, exitCode, calls }) => {
		writeFile("Cargo.toml", '[package]\nname = "example"\n');
		writeFile(
			".aislop/config.yml",
			`version: 1\nengines:\n  format: false\n  lint: false\n  code-quality: false\n  ai-slop: false\n  architecture: false\n  security: ${security}\nsecurity:\n  audit: ${audit}\n`,
		);
		vi.stubEnv("CARGO_HOME", tmpDir);
		vi.spyOn(tooling, "isToolAvailable").mockImplementation(async (tool) => tool === "cargo");
		const run = vi
			.spyOn(subprocess, "runSubprocess")
			.mockImplementation(async (_command, arguments_) => ({
				stdout: arguments_.includes("--list")
					? "    audit    Check dependencies\n"
					: "invalid audit report",
				stderr: "",
				exitCode,
			}));
		const result = await withCwd(tmpDir, () => handleAislopScan({ path: "." }));
		expect(run).toHaveBeenCalledTimes(calls);
		expect(
			result.findings.some((finding) => finding.rule === "security/dependency-audit-skipped"),
		).toBe(audit && security);
	});
	it("returns score + counts + findings for an empty project", async () => {
		writeFile("package.json", JSON.stringify({ name: "tiny" }));
		writeFile("src/index.ts", `export const x = 1\n`);

		const result = await withCwd(tmpDir, () => handleAislopScan({ path: "." }));

		expect(typeof result.score).toBe("number");
		expect(result.score).toBeGreaterThanOrEqual(0);
		expect(result.score).toBeLessThanOrEqual(100);
		expect(result.counts).toMatchObject({ error: expect.any(Number), warning: expect.any(Number) });
		expect(result.qualityGate).toMatchObject({
			failBelow: expect.any(Number),
			passed: expect.any(Boolean),
			errorCount: expect.any(Number),
		});
		expect(Array.isArray(result.findings)).toBe(true);
		expect(result.languages.includes("typescript") || result.languages.includes("javascript")).toBe(
			true,
		);
	});

	it("flags a real ai-slop pattern (`as any`) in the scan result", async () => {
		writeFile("package.json", JSON.stringify({ name: "asany" }));
		writeFile(
			"src/bad.ts",
			[`export function pick(input: unknown) {`, `  return (input as any).deep.path`, `}`, ``].join(
				"\n",
			),
		);

		const result = await withCwd(tmpDir, () => handleAislopScan({ path: "." }));

		const matches = result.findings.filter(
			(f) => f.rule === "ai-slop/unsafe-type-assertion" || f.message.includes("as any"),
		);
		expect(matches.length).toBeGreaterThan(0);
	});

	it("flags a hardcoded path under a configured banned root that is not the runtime home", async () => {
		writeFile("package.json", JSON.stringify({ name: "banned-root" }));
		writeFile(
			".aislop/config.yml",
			[
				"version: 1",
				"aiSlop:",
				"  hardcodedUserPath:",
				"    bannedRoots:",
				"      - /home/example",
			].join("\n"),
		);
		writeFile("src/launch.ts", 'consume("/home/example/project/tool");\n');

		const result = await withCwd(tmpDir, () => handleAislopScan({ path: "." }));

		const matches = result.findings.filter((f) => f.rule === "ai-slop/hardcoded-user-path");
		expect(matches.length).toBeGreaterThan(0);
	});

	it("defaults the path argument to process.cwd when omitted", async () => {
		await withCwd(tmpDir, async () => {
			writeFile("package.json", JSON.stringify({ name: "default-path" }));
			writeFile("src/index.ts", `export const y = 2\n`);
			const result = await handleAislopScan({});
			expect(typeof result.score).toBe("number");
		});
	});
});

describe("aislop_why tool", () => {
	it("returns an anchor link to /patterns for a known ai-slop rule", () => {
		const result = handleAislopWhy({ rule_id: "ai-slop/narrative-comment" });
		expect(result.id).toBe("ai-slop/narrative-comment");
		expect(result.engine).toBe("ai-slop");
		expect(result.docs).toBe(
			"https://scanaislop.com/patterns?utm_source=aislop&utm_medium=mcp&utm_content=rule-docs#narrative-comment",
		);
		expect(result.hint).toContain("aislop rules");
	});

	it("falls back to /patterns root for an id without a slug", () => {
		const result = handleAislopWhy({ rule_id: "complexity" });
		expect(result.docs).toBe(
			"https://scanaislop.com/patterns?utm_source=aislop&utm_medium=mcp&utm_content=rule-docs",
		);
	});

	it("preserves engine name from any rule prefix (security, complexity, arch)", () => {
		expect(handleAislopWhy({ rule_id: "security/sql-injection" }).engine).toBe("security");
		expect(handleAislopWhy({ rule_id: "complexity/function-too-long" }).engine).toBe("complexity");
		expect(handleAislopWhy({ rule_id: "arch/no-cross-layer-imports" }).engine).toBe("arch");
	});
});

describe("aislop_baseline tool", () => {
	it("returns exists=false with a hint when no baseline exists", async () => {
		const result = await withCwd(tmpDir, () => handleAislopBaseline({ path: "." }));
		expect(result.exists).toBe(false);
		expect("hint" in result ? result.hint : "").toContain("aislop hook baseline");
	});

	it("returns score + lastScanAt when baseline.json is present", async () => {
		const baselineDir = path.join(tmpDir, ".aislop");
		fs.mkdirSync(baselineDir);
		fs.writeFileSync(
			path.join(baselineDir, "baseline.json"),
			JSON.stringify({
				schema: "aislop.baseline.v1",
				updatedAt: "2026-04-19T00:00:00Z",
				score: 87,
				byEngine: { lint: 95 },
				fileCount: 42,
			}),
		);

		const result = await withCwd(tmpDir, () => handleAislopBaseline({ path: "." }));
		expect(result.exists).toBe(true);
		expect("score" in result ? result.score : 0).toBe(87);
		expect("lastScanAt" in result ? result.lastScanAt : "").toBe("2026-04-19T00:00:00Z");
		expect("fileCount" in result ? result.fileCount : 0).toBe(42);
	});
});

describe("MCP path confinement", () => {
	it("rejects scan paths outside the server cwd", async () => {
		const outsideDir = fs.mkdtempSync(path.join(os.tmpdir(), "aislop-mcp-outside-"));
		try {
			await withCwd(tmpDir, async () => {
				await expect(handleAislopScan({ path: outsideDir })).rejects.toThrow(
					/MCP path must stay within the server cwd/,
				);
			});
		} finally {
			fs.rmSync(outsideDir, { recursive: true, force: true });
		}
	});

	it("rejects traversal before the fix tool can spawn a fixer", async () => {
		await withCwd(tmpDir, async () => {
			await expect(handleAislopFix({ path: "..", force: true })).rejects.toThrow(
				/MCP path must stay within the server cwd/,
			);
		});
	});
});
