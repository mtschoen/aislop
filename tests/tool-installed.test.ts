import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { isToolInstalled } from "../src/utils/subprocess.js";
import { removeFixtureDirectory } from "./helpers/remove-fixture-directory.js";

const { spawnCalls } = vi.hoisted(() => ({ spawnCalls: [] as string[] }));

vi.mock("node:child_process", async (importOriginal) => {
	const actual = await importOriginal<typeof import("node:child_process")>();
	const spawn = ((command: string, ...rest: unknown[]) => {
		spawnCalls.push(command);
		return (actual.spawn as (...parameters: unknown[]) => unknown)(command, ...rest);
	}) as typeof actual.spawn;
	return { ...actual, default: { ...actual, spawn }, spawn };
});

describe("isToolInstalled", () => {
	let pathDirectory: string;

	beforeEach(() => {
		pathDirectory = fs.mkdtempSync(path.join(os.tmpdir(), "aislop-tool-installed-"));
		spawnCalls.length = 0;
	});

	afterEach(async () => {
		vi.unstubAllEnvs();
		await removeFixtureDirectory(pathDirectory);
	});

	it("detects system tools that are definitely on the PATH", async () => {
		// node and git are guaranteed to be installed for vitest / git checkout to even run.
		expect(await isToolInstalled("node")).toBe(true);
		expect(await isToolInstalled("git")).toBe(true);
	});

	it("returns false for completely non-existent tools", async () => {
		expect(await isToolInstalled("non-existent-tool-xyz-123")).toBe(false);
	});

	it("answers from PATH without starting a process", async () => {
		await isToolInstalled("node");
		await isToolInstalled("non-existent-tool-xyz-123");

		expect(spawnCalls).toEqual([]);
	});

	it.runIf(process.platform === "win32")(
		"finds a Windows command through a PATHEXT extension",
		{ tags: ["OsSpecific"] },
		async () => {
			fs.writeFileSync(path.join(pathDirectory, "fixture-tool.cmd"), "@echo off\r\n");
			vi.stubEnv("PATH", pathDirectory);
			vi.stubEnv("PATHEXT", ".EXE;.CMD");

			expect(await isToolInstalled("fixture-tool")).toBe(true);
		},
	);

	it.runIf(process.platform !== "win32")(
		"requires the execute bit on POSIX",
		{ tags: ["OsSpecific"] },
		async () => {
			const toolPath = path.join(pathDirectory, "fixture-tool");
			fs.writeFileSync(toolPath, "#!/bin/sh\n", { mode: 0o644 });
			vi.stubEnv("PATH", pathDirectory);
			expect(await isToolInstalled("fixture-tool")).toBe(false);

			fs.chmodSync(toolPath, 0o755);
			expect(await isToolInstalled("fixture-tool")).toBe(true);
		},
	);

	it.runIf(process.platform !== "win32" && process.getuid?.() !== 0)(
		"rejects a POSIX tool with execute permission only for other users",
		{ tags: ["OsSpecific"] },
		async () => {
			const toolPath = path.join(pathDirectory, "fixture-tool");
			fs.writeFileSync(toolPath, "#!/bin/sh\n");
			fs.chmodSync(toolPath, 0o641);
			vi.stubEnv("PATH", pathDirectory);

			expect(await isToolInstalled("fixture-tool")).toBe(false);
		},
	);

	describe("POSIX PATH edge cases", { tags: ["OsSpecific"] }, () => {
		it.runIf(process.platform !== "win32").each([
			["trailing empty entry", ":", true],
			["empty value", "", true],
			["unset PATH", undefined, false],
		] as const)("handles POSIX PATH with %s without spawning", async (_, suffix, installed) => {
			const previousDirectory = process.cwd();
			fs.writeFileSync(path.join(pathDirectory, "fixture-tool"), "#!/bin/sh\n", { mode: 0o755 });
			vi.stubEnv("PATH", suffix === ":" ? `${path.join(pathDirectory, "missing")}:` : suffix);
			process.chdir(pathDirectory);
			try {
				expect(await isToolInstalled("fixture-tool")).toBe(installed);
				expect(spawnCalls).toEqual([]);
			} finally {
				process.chdir(previousDirectory);
			}
		});
	});

	it.runIf(process.platform !== "win32")(
		"follows a POSIX PATH symlink before resolving its parent without spawning (PR 260)",
		{ tags: ["OsSpecific"] },
		async () => {
			const toolchain = path.join(pathDirectory, "toolchain");
			const bin = path.join(toolchain, "bin");
			const symlink = path.join(pathDirectory, "toolchain-bin");
			fs.mkdirSync(bin, { recursive: true });
			fs.symlinkSync(bin, symlink);
			fs.writeFileSync(path.join(toolchain, "fixture-tool"), "#!/bin/sh\n", { mode: 0o755 });
			vi.stubEnv("PATH", `${symlink}/../`);

			expect(await isToolInstalled("fixture-tool")).toBe(true);
			expect(spawnCalls).toEqual([]);
		},
	);

	it("ignores a directory named like the tool", async () => {
		fs.mkdirSync(path.join(pathDirectory, "fixture-tool"));
		vi.stubEnv("PATH", pathDirectory);

		expect(await isToolInstalled("fixture-tool")).toBe(false);
	});
});
