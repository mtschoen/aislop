import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { DEFAULT_CONFIG } from "../src/config/defaults.js";
import type { EngineContext, EngineResult } from "../src/engines/types.js";
import { printDotnetAuditCacheHits } from "../src/output/engine-failures.js";
import { buildJsonOutput } from "../src/output/json.js";
import { SubprocessTimeoutError } from "../src/utils/subprocess.js";
import { removeFixtureDirectory } from "./helpers/remove-fixture-directory.js";

const { mockedRunSubprocess } = vi.hoisted(() => ({ mockedRunSubprocess: vi.fn() }));

vi.mock("../src/utils/subprocess.js", async (importOriginal) => {
	const actual = await importOriginal<typeof import("../src/utils/subprocess.js")>();
	return { ...actual, runSubprocess: mockedRunSubprocess };
});

const { inspectDependencyAudit } = await import("../src/engines/security/audit.js");
const { inspectDotnetAudit } = await import("../src/engines/security/audit-dotnet.js");
const {
	computeDotnetAuditCacheKey,
	formatDotnetAuditCacheAge,
	readDotnetAuditCacheEntry,
	resolveDotnetAuditCacheConfig,
	resolveDotnetVersion,
	writeDotnetAuditCacheEntry,
} = await import("../src/engines/security/audit-dotnet-cache.js");

const HOUR_MS = 60 * 60 * 1000;
const BASE_TIME = Date.UTC(2026, 11, 14, 12, 0, 0);

const createdDirs: string[] = [];

const makeTempDir = (prefix: string): string => {
	const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
	createdDirs.push(dir);
	return dir;
};

afterEach(async () => {
	mockedRunSubprocess.mockReset();
	vi.restoreAllMocks();
	for (const dir of createdDirs.splice(0)) {
		await removeFixtureDirectory(dir);
	}
});

const createProject = (
	rootDir: string,
	relativeCsproj: string,
	assetsContent: string | null = '{"version":3,"targets":{}}',
	layout: "local" | "central" = "local",
): string => {
	const csprojPath = path.join(rootDir, relativeCsproj);
	fs.mkdirSync(path.dirname(csprojPath), { recursive: true });
	fs.writeFileSync(csprojPath, '<Project Sdk="Microsoft.NET.Sdk" />\n');
	if (assetsContent !== null) {
		const projectName = path.basename(csprojPath, ".csproj");
		const assetsPath =
			layout === "local"
				? path.join(path.dirname(csprojPath), "obj", "project.assets.json")
				: path.join(rootDir, "artifacts", "obj", projectName, "project.assets.json");
		fs.mkdirSync(path.dirname(assetsPath), { recursive: true });
		fs.writeFileSync(assetsPath, assetsContent);
	}
	return csprojPath;
};

const vulnerableReport = (
	csprojPath: string,
	advisoryUrl = "https://github.com/advisories/GHSA-5crp-9r3c-p9vr",
): string =>
	JSON.stringify({
		version: 1,
		projects: [
			{
				path: csprojPath,
				frameworks: [
					{
						framework: "net10.0",
						topLevelPackages: [
							{
								id: "Newtonsoft.Json",
								resolvedVersion: "12.0.1",
								vulnerabilities: [{ severity: "High", advisoryurl: advisoryUrl }],
							},
						],
					},
				],
			},
		],
	});

const cleanReport = (csprojPath: string): string =>
	JSON.stringify({
		version: 1,
		projects: [{ path: csprojPath, frameworks: [] }],
	});

const makeFakeRunner = (
	sdkVersion: string,
	listHandler: (args: string[]) => Promise<{ stdout: string; stderr: string; exitCode: number }>,
) => {
	const calls: Array<{ command: string; args: string[] }> = [];
	const run = vi.fn(async (command: string, args: string[]) => {
		calls.push({ command, args });
		if (command === "dotnet" && args[0] === "--version") {
			return { stdout: `${sdkVersion}\n`, stderr: "", exitCode: 0 };
		}
		if (command === "dotnet" && args[0] === "list") {
			return listHandler(args);
		}
		throw new Error(`Unexpected command: ${command} ${args.join(" ")}`);
	});
	return { run, calls };
};

describe("audit-dotnet-cache", () => {
	it("preserves exact uncached behavior when AISLOP_AUDIT_CACHE_HOME is unset", async () => {
		const root = makeTempDir("aislop-audit-unset-");
		const csproj = createProject(root, "src/App/App.csproj");
		const { run, calls } = makeFakeRunner("10.0.114", async () => ({
			stdout: cleanReport(csproj),
			stderr: "",
			exitCode: 0,
		}));

		const first = await inspectDotnetAudit(
			{ rootDirectory: root, dependencyAuditFiles: ["src/App/App.csproj"] },
			5000,
			{ env: {}, now: () => BASE_TIME, run },
		);
		const second = await inspectDotnetAudit(
			{ rootDirectory: root, dependencyAuditFiles: ["src/App/App.csproj"] },
			5000,
			{ env: {}, now: () => BASE_TIME + 1000, run },
		);

		expect(first).toEqual({ diagnostics: [], completed: true });
		expect(second).toEqual({ diagnostics: [], completed: true });
		expect("dotnetAudit" in first).toBe(false);
		expect(calls.filter((c) => c.args[0] === "--version")).toHaveLength(0);
		expect(calls.filter((c) => c.args[0] === "list")).toHaveLength(2);
	});

	it("hits cache within TTL with zero dotnet list calls and skips MSBuild lock wait", async () => {
		const root = makeTempDir("aislop-audit-hit-");
		const cacheDir = makeTempDir("aislop-audit-cache-");
		const csproj = createProject(root, "src/App/App.csproj");
		const { run, calls } = makeFakeRunner("10.0.114", async () => ({
			stdout: vulnerableReport(csproj),
			stderr: "",
			exitCode: 0,
		}));
		const env = { AISLOP_AUDIT_CACHE_HOME: cacheDir };
		const passes1: string[] = [];
		const passes2: string[] = [];

		let now = BASE_TIME;
		const first = await inspectDotnetAudit(
			{
				rootDirectory: root,
				dependencyAuditFiles: ["src/App/App.csproj"],
				msbuildTiming: {
					now: () => now,
					observe: (phase, pass) => {
						if (phase === "finished") passes1.push(pass.label);
					},
				},
			},
			5000,
			{ env, now: () => now, run },
		);

		now = BASE_TIME + 2 * 60 * 1000;
		const second = await inspectDotnetAudit(
			{
				rootDirectory: root,
				dependencyAuditFiles: ["src/App/App.csproj"],
				msbuildTiming: {
					now: () => now,
					observe: (phase, pass) => {
						if (phase === "finished") passes2.push(pass.label);
					},
				},
			},
			5000,
			{ env, now: () => now, run },
		);

		expect(first.completed).toBe(true);
		expect(first.dotnetAudit).toEqual([{ project: "src/App/App.csproj", cacheHit: false }]);
		expect(passes1).toEqual(["dotnet list package"]);

		expect(second.completed).toBe(true);
		expect(second.diagnostics).toEqual(first.diagnostics);
		expect(second.dotnetAudit).toEqual([
			{ project: "src/App/App.csproj", cacheHit: true, ageMs: 120_000 },
		]);
		expect(passes2).toEqual([]);
		expect(calls.filter((c) => c.args[0] === "--version")).toHaveLength(2);
		expect(calls.filter((c) => c.args[0] === "list")).toHaveLength(1);
	});

	it("invalidates on project.assets.json change, supports central artifacts layout, and bypasses missing assets", async () => {
		const root = makeTempDir("aislop-audit-assets-");
		const cacheDir = makeTempDir("aislop-audit-cache-");
		const localCsproj = createProject(root, "src/Local/Local.csproj", '{"v":1}', "local");
		const centralCsproj = createProject(root, "src/Central/Central.csproj", '{"v":1}', "central");
		const noAssetsCsproj = createProject(root, "src/Cold/Cold.csproj", null);

		const { run, calls } = makeFakeRunner("10.0.114", async (args) => {
			const target = args[1];
			const fullPath =
				target === "src/Local/Local.csproj"
					? localCsproj
					: target === "src/Central/Central.csproj"
						? centralCsproj
						: noAssetsCsproj;
			return { stdout: cleanReport(fullPath), stderr: "", exitCode: 0 };
		});
		const env = { AISLOP_AUDIT_CACHE_HOME: cacheDir };
		const context = {
			rootDirectory: root,
			dependencyAuditFiles: [
				"src/Local/Local.csproj",
				"src/Central/Central.csproj",
				"src/Cold/Cold.csproj",
			],
		};

		await inspectDotnetAudit(context, 5000, { env, now: () => BASE_TIME, run });
		expect(calls.filter((c) => c.args[0] === "list")).toHaveLength(3);

		// Modify Local assets; Central stays cached; Cold has no assets so it always runs live.
		fs.writeFileSync(path.join(root, "src/Local/obj/project.assets.json"), '{"v":2}');
		const second = await inspectDotnetAudit(context, 5000, {
			env,
			now: () => BASE_TIME + 5000,
			run,
		});

		expect(second.dotnetAudit).toEqual([
			{ project: "src/Central/Central.csproj", cacheHit: true, ageMs: 5000 },
			{ project: "src/Cold/Cold.csproj", cacheHit: false },
			{ project: "src/Local/Local.csproj", cacheHit: false },
		]);
		expect(calls.filter((c) => c.args[0] === "list")).toHaveLength(5);
	});

	it("misses when SDK version or project path changes", () => {
		const root = makeTempDir("aislop-audit-keys-");
		createProject(root, "src/A/A.csproj", '{"same":true}');
		createProject(root, "src/B/B.csproj", '{"same":true}');

		const keyA10 = computeDotnetAuditCacheKey(root, "src/A/A.csproj", "10.0.114");
		const keyA11 = computeDotnetAuditCacheKey(root, "src/A/A.csproj", "10.0.200");
		const keyB10 = computeDotnetAuditCacheKey(root, "src/B/B.csproj", "10.0.114");

		expect(keyA10).toBeTruthy();
		expect(keyA10).not.toBe(keyA11);
		expect(keyA10).not.toBe(keyB10);
	});

	it("expires at or past TTL, rejects future timestamps, and fails closed when refresh fails", async () => {
		const root = makeTempDir("aislop-audit-expiry-");
		const cacheDir = makeTempDir("aislop-audit-cache-");
		const csproj = createProject(root, "App.csproj");
		const env = { AISLOP_AUDIT_CACHE_HOME: cacheDir };
		const context = { rootDirectory: root, dependencyAuditFiles: ["App.csproj"] };

		const live = makeFakeRunner("10.0.114", async () => ({
			stdout: vulnerableReport(csproj),
			stderr: "",
			exitCode: 0,
		}));
		await inspectDotnetAudit(context, 5000, { env, now: () => BASE_TIME, run: live.run });

		// Future timestamp (ageMs < 0) misses.
		const key = computeDotnetAuditCacheKey(root, "App.csproj", "10.0.114")!;
		expect(
			readDotnetAuditCacheEntry(cacheDir, key, 24 * HOUR_MS, BASE_TIME - 1, () => true),
		).toBeNull();

		// At exact TTL (ageMs === ttlMs), misses; live failures never serve expired data.
		const failingCases: Array<() => Promise<{ stdout: string; stderr: string; exitCode: number }>> =
			[
				async () => ({ stdout: "", stderr: "network error", exitCode: 1 }),
				async () => {
					throw new SubprocessTimeoutError("dotnet", 5000, "", "");
				},
				async () => ({ stdout: '{"unrelated":true}', stderr: "", exitCode: 0 }),
				async () => {
					throw new Error("spawn ENOENT");
				},
			];

		for (const failHandler of failingCases) {
			const failing = makeFakeRunner("10.0.114", failHandler);
			const result = await inspectDotnetAudit(context, 5000, {
				env,
				now: () => BASE_TIME + 24 * HOUR_MS,
				run: failing.run,
			});
			expect(result.completed).toBe(false);
			expect(result.dotnetAudit).toEqual([{ project: "App.csproj", cacheHit: false }]);
			expect(result.diagnostics.some((d) => d.rule === "security/dependency-audit-skipped")).toBe(
				true,
			);
			expect(result.diagnostics.some((d) => d.rule === "security/vulnerable-dependency")).toBe(
				false,
			);
		}
	});

	it("writes nothing to cache on failed, timed-out, or invalid-report runs", async () => {
		const root = makeTempDir("aislop-audit-nowrite-");
		const cacheDir = makeTempDir("aislop-audit-cache-");
		createProject(root, "App.csproj");
		const env = { AISLOP_AUDIT_CACHE_HOME: cacheDir };
		const context = { rootDirectory: root, dependencyAuditFiles: ["App.csproj"] };

		const handlers = [
			async () => ({ stdout: "", stderr: "boom", exitCode: 1 }),
			async () => {
				throw new SubprocessTimeoutError("dotnet", 1000, "", "");
			},
			async () => ({ stdout: "not json", stderr: "", exitCode: 0 }),
		];
		for (const handler of handlers) {
			const { run } = makeFakeRunner("10.0.114", handler);
			await inspectDotnetAudit(context, 5000, { env, now: () => BASE_TIME, run });
		}
		expect(fs.readdirSync(cacheDir)).toEqual([]);
	});

	it("treats malformed JSON, wrong schema version, or non-report cache entries as misses and overwrites them", async () => {
		const root = makeTempDir("aislop-audit-corrupt-");
		const cacheDir = makeTempDir("aislop-audit-cache-");
		const csproj = createProject(root, "App.csproj");
		const key = computeDotnetAuditCacheKey(root, "App.csproj", "10.0.114")!;
		const entryPath = path.join(cacheDir, `${key}.json`);
		const env = { AISLOP_AUDIT_CACHE_HOME: cacheDir };
		const context = { rootDirectory: root, dependencyAuditFiles: ["App.csproj"] };

		const corruptPayloads = [
			"{not valid json",
			JSON.stringify({
				schemaVersion: "999",
				cachedAt: BASE_TIME,
				rootDirectory: root,
				stdout: cleanReport(csproj),
			}),
			JSON.stringify({
				schemaVersion: "1",
				cachedAt: BASE_TIME,
				rootDirectory: root,
				stdout: JSON.stringify({ unrelated: true }),
			}),
		];

		for (const payload of corruptPayloads) {
			fs.writeFileSync(entryPath, payload);
			const { run, calls } = makeFakeRunner("10.0.114", async () => ({
				stdout: cleanReport(csproj),
				stderr: "",
				exitCode: 0,
			}));
			const res = await inspectDotnetAudit(context, 5000, {
				env,
				now: () => BASE_TIME + 1000,
				run,
			});
			expect(res.completed).toBe(true);
			expect(res.dotnetAudit).toEqual([{ project: "App.csproj", cacheHit: false }]);
			expect(calls.filter((c) => c.args[0] === "list")).toHaveLength(1);
			const stored = JSON.parse(fs.readFileSync(entryPath, "utf8")) as { schemaVersion: string };
			expect(stored.schemaVersion).toBe("1");
		}
	});

	it("warns and falls back on invalid TTL or failed dotnet --version, and honors fractional TTL", async () => {
		const root = makeTempDir("aislop-audit-ttl-");
		const cacheDir = makeTempDir("aislop-audit-cache-");
		const csproj = createProject(root, "App.csproj");
		const stderrSpy = vi.spyOn(process.stderr, "write").mockImplementation(() => true);

		for (const badTtl of ["0", "-1", "abc", "Infinity"]) {
			expect(
				resolveDotnetAuditCacheConfig({
					AISLOP_AUDIT_CACHE_HOME: cacheDir,
					AISLOP_AUDIT_CACHE_TTL_HOURS: badTtl,
				}),
			).toBeNull();
		}
		expect(stderrSpy).toHaveBeenCalledTimes(4);

		const failedVersionRun = vi.fn(async () => ({ stdout: "", stderr: "err", exitCode: 1 }));
		expect(await resolveDotnetVersion(root, 5000, failedVersionRun)).toBeNull();

		// Fractional TTL (0.5h = 30m): hits at 29m, misses at 30m.
		const env = { AISLOP_AUDIT_CACHE_HOME: cacheDir, AISLOP_AUDIT_CACHE_TTL_HOURS: "0.5" };
		const context = { rootDirectory: root, dependencyAuditFiles: ["App.csproj"] };
		const { run, calls } = makeFakeRunner("10.0.114", async () => ({
			stdout: cleanReport(csproj),
			stderr: "",
			exitCode: 0,
		}));

		await inspectDotnetAudit(context, 5000, { env, now: () => BASE_TIME, run });
		const hit = await inspectDotnetAudit(context, 5000, {
			env,
			now: () => BASE_TIME + 29 * 60 * 1000,
			run,
		});
		const miss = await inspectDotnetAudit(context, 5000, {
			env,
			now: () => BASE_TIME + 30 * 60 * 1000,
			run,
		});
		expect(hit.dotnetAudit).toEqual([
			{ project: "App.csproj", cacheHit: true, ageMs: 29 * 60 * 1000 },
		]);
		expect(miss.dotnetAudit).toEqual([{ project: "App.csproj", cacheHit: false }]);
		expect(calls.filter((c) => c.args[0] === "list")).toHaveLength(2);
	});

	it("leaves one valid entry and zero leftover temp files under concurrent writes", async () => {
		const cacheDir = makeTempDir("aislop-audit-concurrent-");
		const key = "a".repeat(64);
		const payloadA = JSON.stringify({ version: 1, projects: [{ path: "/tmp/A.csproj" }] });
		const payloadB = JSON.stringify({ version: 1, projects: [{ path: "/tmp/B.csproj" }] });

		await Promise.all([
			Promise.resolve().then(() =>
				writeDotnetAuditCacheEntry(cacheDir, key, {
					cachedAt: BASE_TIME,
					rootDirectory: "/tmp",
					stdout: payloadA,
				}),
			),
			Promise.resolve().then(() =>
				writeDotnetAuditCacheEntry(cacheDir, key, {
					cachedAt: BASE_TIME + 1,
					rootDirectory: "/tmp",
					stdout: payloadB,
				}),
			),
		]);

		const files = fs.readdirSync(cacheDir);
		expect(files).toEqual([`${key}.json`]);
		const parsed = JSON.parse(fs.readFileSync(path.join(cacheDir, `${key}.json`), "utf8")) as {
			stdout: string;
		};
		expect([payloadA, payloadB]).toContain(parsed.stdout);
	});

	it("evaluates security.acceptedAdvisories fresh on a cache hit", async () => {
		const root = makeTempDir("aislop-audit-policy-");
		const cacheDir = makeTempDir("aislop-audit-cache-");
		const csproj = createProject(root, "App.csproj");

		mockedRunSubprocess.mockImplementation(async (command: string, args: string[]) => {
			if (command === "dotnet" && args[0] === "--version") {
				return { stdout: "10.0.114\n", stderr: "", exitCode: 0 };
			}
			if (command === "dotnet" && args[0] === "list") {
				return { stdout: vulnerableReport(csproj), stderr: "", exitCode: 0 };
			}
			throw new Error(`Unexpected: ${command}`);
		});

		const previousHome = process.env.AISLOP_AUDIT_CACHE_HOME;
		process.env.AISLOP_AUDIT_CACHE_HOME = cacheDir;
		try {
			const baseContext: EngineContext = {
				rootDirectory: root,
				languages: ["csharp"],
				frameworks: [],
				dependencyAuditFiles: ["App.csproj"],
				installedTools: { dotnet: true },
				config: {
					...DEFAULT_CONFIG,
					lint: {
						...DEFAULT_CONFIG.lint,
						csharp: { ...DEFAULT_CONFIG.lint.csharp, projectEvaluation: true },
					},
				},
			};

			const first = await inspectDependencyAudit(baseContext);
			expect(first.dotnetAudit).toEqual([{ project: "App.csproj", cacheHit: false }]);
			expect(first.diagnostics.map((d) => d.rule)).toEqual(["security/vulnerable-dependency"]);

			const second = await inspectDependencyAudit({
				...baseContext,
				config: {
					...baseContext.config,
					security: {
						...baseContext.config.security,
						acceptedAdvisories: [
							{
								id: "GHSA-5crp-9r3c-p9vr",
								reason: "Accepted in test",
								until: "2099-01-01",
							},
						],
					},
				},
			});
			expect(second.dotnetAudit?.[0]?.cacheHit).toBe(true);
			expect(second.diagnostics.map((d) => d.rule)).toEqual(["security/accepted-advisory"]);
		} finally {
			if (previousHome === undefined) delete process.env.AISLOP_AUDIT_CACHE_HOME;
			else process.env.AISLOP_AUDIT_CACHE_HOME = previousHome;
		}
	});

	it("preserves repo-relative POSIX filePath when a cached report is hit from a different root", async () => {
		const rootA = makeTempDir("aislop-audit-rootA-");
		const rootB = makeTempDir("aislop-audit-rootB-");
		const cacheDir = makeTempDir("aislop-audit-cache-");
		const csprojA = createProject(rootA, "src/App/App.csproj", '{"shared":true}');
		createProject(rootB, "src/App/App.csproj", '{"shared":true}');
		const env = { AISLOP_AUDIT_CACHE_HOME: cacheDir };

		const runnerA = makeFakeRunner("10.0.114", async () => ({
			stdout: vulnerableReport(csprojA),
			stderr: "",
			exitCode: 0,
		}));
		const runnerB = makeFakeRunner("10.0.114", async () => {
			throw new Error("should not run live on rootB");
		});

		const first = await inspectDotnetAudit(
			{ rootDirectory: rootA, dependencyAuditFiles: ["src/App/App.csproj"] },
			5000,
			{ env, now: () => BASE_TIME, run: runnerA.run },
		);
		const second = await inspectDotnetAudit(
			{ rootDirectory: rootB, dependencyAuditFiles: ["src/App/App.csproj"] },
			5000,
			{ env, now: () => BASE_TIME + 1000, run: runnerB.run },
		);

		expect(first.diagnostics[0]?.filePath).toBe("src/App/App.csproj");
		expect(second.diagnostics[0]?.filePath).toBe("src/App/App.csproj");
		expect(second.dotnetAudit).toEqual([
			{ project: "src/App/App.csproj", cacheHit: true, ageMs: 1000 },
		]);
	});

	it("emits engines.security.dotnetAudit in JSON output and prints cache-hit notice to stderr", () => {
		expect(formatDotnetAuditCacheAge(250)).toBe("250ms");
		expect(formatDotnetAuditCacheAge(4200)).toBe("4.2s");
		expect(formatDotnetAuditCacheAge(15 * 60 * 1000)).toBe("15m");
		expect(formatDotnetAuditCacheAge(2 * HOUR_MS + 5 * 60 * 1000)).toBe("2h 5m");

		const results: EngineResult[] = [
			{
				engine: "security",
				diagnostics: [],
				elapsed: 12,
				skipped: false,
				dotnetAudit: [
					{ project: "src/App/App.csproj", cacheHit: true, ageMs: 120_000 },
					{ project: "src/Worker/Worker.csproj", cacheHit: false },
				],
			},
		];

		const json = buildJsonOutput(results, { score: 100, label: "Healthy", breakdown: {} }, 1, 12, {
			scoreable: true,
			languages: ["csharp"],
			frameworks: [],
			reasons: [],
		});
		expect(json.engines.security.dotnetAudit).toEqual([
			{ project: "src/App/App.csproj", cacheHit: true, ageMs: 120_000 },
			{ project: "src/Worker/Worker.csproj", cacheHit: false },
		]);

		const stderrChunks: string[] = [];
		vi.spyOn(process.stderr, "write").mockImplementation((chunk) => {
			stderrChunks.push(String(chunk));
			return true;
		});
		printDotnetAuditCacheHits(results);
		expect(stderrChunks.join("")).toBe(
			"aislop: .NET dependency audit used cached result(s): src/App/App.csproj (2m old)\n",
		);
	});
});
