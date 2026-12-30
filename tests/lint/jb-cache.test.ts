import childProcess from "node:child_process";
import { once } from "node:events";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { createInterface } from "node:readline";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { runJbLint } from "../../src/engines/lint/jb.js";
import {
	computeJbCacheKey,
	type JbCacheInputs,
	openJbCacheSession,
	resolveJbIdentity,
} from "../../src/engines/lint/jb-cache.js";
import type { EngineContext } from "../../src/engines/types.js";
import { SubprocessTimeoutError } from "../../src/utils/subprocess.js";
import { removeFixtureDirectory } from "../helpers/remove-fixture-directory.js";

const { runSubprocessMock } = vi.hoisted(() => ({ runSubprocessMock: vi.fn() }));
vi.mock("../../src/utils/subprocess.js", async (importOriginal) => {
	const original = await importOriginal<typeof import("../../src/utils/subprocess.js")>();
	const { withDotnetSolutionList } = await import("../helpers/dotnet-solution-list.js");
	return { ...original, runSubprocess: withDotnetSolutionList(runSubprocessMock) };
});

const baseInputs = (rootDirectory: string): JbCacheInputs => ({
	rootDirectory,
	target: "App.sln",
	jbIdentity: "2026.2.3.1",
	settingsContent: "<settings/>",
	severityFloor: "SUGGESTION",
	projectScope: "App;App.Tests",
	includeCsharp: true,
	includeCpp: false,
	msbuildProperties: [],
	aislopVersion: "0.16.0",
});

describe("computeJbCacheKey", () => {
	let root: string;
	beforeEach(() => {
		root = fs.mkdtempSync(path.join(os.tmpdir(), "aislop-jbkey-"));
		fs.writeFileSync(path.join(root, ".editorconfig"), "root = true\n");
		fs.mkdirSync(path.join(root, "src"));
		fs.writeFileSync(path.join(root, "src", ".editorconfig"), "[*.cs]\n");
	});
	afterEach(() => removeFixtureDirectory(root));

	it("is stable for identical inputs", () => {
		expect(computeJbCacheKey(baseInputs(root), "")).toBe(computeJbCacheKey(baseInputs(root), ""));
	});

	it("keeps the same cache key after a same-version launcher timestamp change", async () => {
		const launcher = path.resolve(root, "jb");
		fs.writeFileSync(launcher, "fixture launcher");
		const probe = async (_command: string, args: string[]) => ({
			exitCode: 0,
			stdout:
				args[1] === "--help"
					? "JetBrains Inspect Code 2026.2\nUsage: jb inspectcode\n"
					: "JetBrains Inspect Code 2026.2\nVersion: 2026.2.3.1\n",
		});
		const identityAt = async (timestamp: Date) => {
			fs.utimesSync(launcher, timestamp, timestamp);
			const identity = await resolveJbIdentity(launcher, root, probe);
			if (identity === null) throw new Error("Expected a persistent jb identity");
			return { identity, mtime: fs.statSync(launcher).mtimeMs };
		};
		const first = await identityAt(new Date("2026-01-01T00:00:00Z"));
		const second = await identityAt(new Date("2026-01-02T00:00:00Z"));
		expect(first.mtime).not.toBe(second.mtime);
		const inputs = baseInputs(root);
		expect(computeJbCacheKey({ ...inputs, jbIdentity: first.identity }, "1")).toBe(
			computeJbCacheKey({ ...inputs, jbIdentity: second.identity }, "1"),
		);
	});

	it.each<[string, Partial<JbCacheInputs>]>([
		["jb build version", { jbIdentity: "2026.2.3.2" }],
		["settings content", { settingsContent: "<settings changed/>" }],
		["severity floor", { severityFloor: "WARNING" }],
		["project list", { projectScope: "App" }],
		["aislop version", { aislopVersion: "0.17.0" }],
		["target", { target: "Other.sln" }],
		["msbuild properties", { msbuildProperties: ["Configuration=Release"] }],
		["languages", { includeCpp: true }],
	])("changes when the %s changes", (_name, override) => {
		expect(computeJbCacheKey({ ...baseInputs(root), ...override }, "")).not.toBe(
			computeJbCacheKey(baseInputs(root), ""),
		);
	});

	it("distinguishes empty, single, multiple, and reordered msbuildProperties", () => {
		const empty = computeJbCacheKey(baseInputs(root), "");
		const single = computeJbCacheKey(
			{ ...baseInputs(root), msbuildProperties: ["Configuration=Release"] },
			"",
		);
		const pair = computeJbCacheKey(
			{ ...baseInputs(root), msbuildProperties: ["Configuration=Release", "Platform=x64"] },
			"",
		);
		const reversed = computeJbCacheKey(
			{ ...baseInputs(root), msbuildProperties: ["Platform=x64", "Configuration=Release"] },
			"",
		);
		expect(new Set([empty, single, pair, reversed]).size).toBe(4);
	});

	it("changes when the epoch changes", () => {
		expect(computeJbCacheKey(baseInputs(root), "2")).not.toBe(
			computeJbCacheKey(baseInputs(root), "1"),
		);
	});

	it("changes when any .editorconfig in the tree is edited", () => {
		const before = computeJbCacheKey(baseInputs(root), "");
		fs.writeFileSync(
			path.join(root, "src", ".editorconfig"),
			"[*.cs]\ndotnet_diagnostic.X.severity=error\n",
		);
		expect(computeJbCacheKey(baseInputs(root), "")).not.toBe(before);
	});

	it("changes when a .DotSettings file is edited and ignores bin and obj", () => {
		const before = computeJbCacheKey(baseInputs(root), "");
		fs.mkdirSync(path.join(root, "obj"));
		fs.writeFileSync(path.join(root, "obj", ".editorconfig"), "generated");
		expect(computeJbCacheKey(baseInputs(root), "")).toBe(before);
		fs.writeFileSync(path.join(root, "App.sln.DotSettings"), "<a/>");
		expect(computeJbCacheKey(baseInputs(root), "")).not.toBe(before);
	});
});

describe("openJbCacheSession", () => {
	let root: string;
	let cachesRoot: string;
	const environment = (): NodeJS.ProcessEnv => ({ AISLOP_JB_CACHES_HOME: cachesRoot });
	beforeEach(() => {
		root = fs.mkdtempSync(path.join(os.tmpdir(), "aislop-jbsession-"));
		cachesRoot = path.join(root, "caches");
	});
	afterEach(() => removeFixtureDirectory(root));

	it("uses a removed-on-close temporary directory when the variable is unset", () => {
		const session = openJbCacheSession(baseInputs(root), {});
		expect(session.persistent).toBe(false);
		expect(session.cachesHome).toBe(session.reportDirectory);
		expect(path.basename(session.cachesHome)).toMatch(/^aislop-jb-/);
		session.close();
		expect(fs.existsSync(session.cachesHome)).toBe(false);
	});

	it("keeps the keyed directory across sessions and reports it restored", () => {
		const first = openJbCacheSession(baseInputs(root), environment());
		expect(first.persistent).toBe(true);
		expect(first.restored).toBe(false);
		fs.writeFileSync(path.join(first.cachesHome, "model.bin"), "x");
		first.close();
		expect(fs.existsSync(first.cachesHome)).toBe(true);
		expect(fs.existsSync(first.reportDirectory)).toBe(false);
		const second = openJbCacheSession(baseInputs(root), environment());
		expect(second.cachesHome).toBe(first.cachesHome);
		expect(second.restored).toBe(true);
		second.discard();
		expect(second.restored).toBe(false);
		expect(fs.readdirSync(second.cachesHome)).toEqual([]);
		second.close();
	});

	it("starts empty when the epoch changes", () => {
		const first = openJbCacheSession(baseInputs(root), environment());
		fs.writeFileSync(path.join(first.cachesHome, "model.bin"), "x");
		first.close();
		const second = openJbCacheSession(baseInputs(root), {
			...environment(),
			AISLOP_JB_CACHE_EPOCH: "2",
		});
		expect(second.restored).toBe(false);
		expect(second.cachesHome).not.toBe(first.cachesHome);
		second.close();
	});

	it("gives a concurrent run private caches while the lock is held", () => {
		const first = openJbCacheSession(baseInputs(root), environment());
		const second = openJbCacheSession(baseInputs(root), environment());
		expect(second.persistent).toBe(false);
		expect(second.notice).toContain("in use by another aislop run");
		expect(second.cachesHome).not.toBe(first.cachesHome);
		second.close();
		first.close();
		const third = openJbCacheSession(baseInputs(root), environment());
		expect(third.persistent).toBe(true);
		third.close();
	});

	it.skipIf(process.platform !== "linux")(
		"reclaims the same persistent cache after SIGKILL (#341)",
		{ tags: ["OsSpecific"] },
		async ({ onTestFinished }) => {
			const cacheModule = new URL("../../src/engines/lint/jb-cache.ts", import.meta.url);
			const owner = childProcess.spawn(
				process.execPath,
				[
					"--experimental-strip-types",
					"--input-type=module",
					"-e",
					`import { writeFileSync } from "node:fs";
					import { registerHooks } from "node:module";
					registerHooks({ resolve(specifier, context, next) {
						return next(specifier.replace(/\\.js$/, ".ts"), context);
					} });
					const { openJbCacheSession } = await import(${JSON.stringify(cacheModule.href)});
					const session = openJbCacheSession(${JSON.stringify(baseInputs(root))}, process.env);
					writeFileSync(session.cachesHome + "/model.bin", "from owner");
					console.log(JSON.stringify({ path: session.cachesHome, persistent: session.persistent }));
					process.stdin.resume();`,
				],
				{ env: { ...process.env, ...environment() }, stdio: ["pipe", "pipe", "inherit"] },
			);
			const closed = once(owner, "close");
			onTestFinished(async () => {
				owner.kill("SIGKILL");
				await closed;
			});
			const lines = createInterface({ input: owner.stdout });
			const ready = await lines[Symbol.asyncIterator]().next();
			lines.close();
			if (ready.done) throw new Error("Cache owner exited without announcing readiness");
			const initial = JSON.parse(ready.value);
			expect(initial.persistent).toBe(true);
			const contender = openJbCacheSession(baseInputs(root), environment());
			try {
				expect(contender.persistent).toBe(false);
				expect(contender.cachesHome).not.toBe(initial.path);
				expect(contender.notice).toContain("in use by another aislop run");
			} finally {
				contender.close();
			}
			owner.kill("SIGKILL");
			expect(await closed).toEqual([null, "SIGKILL"]);
			const recovered = openJbCacheSession(baseInputs(root), environment());
			try {
				expect(recovered.persistent).toBe(true);
				expect(recovered.cachesHome).toBe(initial.path);
				expect(recovered.restored).toBe(true);
				expect(fs.readFileSync(path.join(recovered.cachesHome, "model.bin"), "utf8")).toBe(
					"from owner",
				);
			} finally {
				recovered.close();
			}
		},
	);

	it("handles an existing abandoned sidecar according to the platform protocol", () => {
		const first = openJbCacheSession(baseInputs(root), environment());
		fs.writeFileSync(path.join(first.cachesHome, "model.bin"), "x");
		const lockPath = `${first.cachesHome}.lock`;
		first.close();
		fs.writeFileSync(lockPath, "");
		const second = openJbCacheSession(baseInputs(root), environment());
		if (process.platform === "linux") {
			expect(second.persistent).toBe(true);
			expect(second.restored).toBe(true);
			expect(second.cachesHome).toBe(first.cachesHome);
		} else {
			expect(second.persistent).toBe(false);
			expect(second.notice).toContain("AISLOP_JB_CACHE_EPOCH");
		}
		expect(fs.existsSync(lockPath)).toBe(true);
		expect(fs.readdirSync(first.cachesHome)).toContain("model.bin");
		second.close();
	});

	it("switches to a fresh private cache when discarding the keyed cache fails", () => {
		const first = openJbCacheSession(baseInputs(root), environment());
		fs.writeFileSync(path.join(first.cachesHome, "model.bin"), "x");
		first.close();
		const second = openJbCacheSession(baseInputs(root), environment());
		const keyedDirectory = second.cachesHome;
		const errorSpy = vi.spyOn(console, "error").mockImplementation(() => {});
		const originalRmSync = fs.rmSync.bind(fs);
		const rmSpy = vi.spyOn(fs, "rmSync").mockImplementation((target, options) => {
			if (target === keyedDirectory) {
				const err = new Error("EBUSY: resource busy or locked") as NodeJS.ErrnoException;
				err.code = "EBUSY";
				throw err;
			}
			return originalRmSync(target, options);
		});
		try {
			second.discard();
			expect(second.persistent).toBe(false);
			expect(second.restored).toBe(false);
			expect(second.cachesHome).not.toBe(keyedDirectory);
			expect(fs.readdirSync(second.cachesHome)).toEqual([]);
			expect(errorSpy).toHaveBeenCalledWith(expect.stringContaining("rerunning in private caches"));
			const fallbackDirectory = second.cachesHome;
			second.close();
			expect(fs.existsSync(fallbackDirectory)).toBe(false);
		} finally {
			rmSpy.mockRestore();
			errorSpy.mockRestore();
		}
	});

	it("falls back to a temporary directory with a notice when the jb version is unknown", () => {
		const session = openJbCacheSession(null, environment());
		expect(session.persistent).toBe(false);
		expect(session.notice).toContain("jb version could not be determined");
		session.close();
	});

	it.skipIf(process.platform !== "linux").each([
		["unavailable", { error: new Error("spawnSync flock ENOENT"), status: null }, "ENOENT"],
		["failed", { status: 74, stderr: "lock operation failed" }, "lock operation failed"],
	] as const)("falls back privately when flock is %s", (_name, result, reason) => {
		const flock = vi.spyOn(childProcess, "spawnSync").mockReturnValue({
			pid: 0,
			output: [],
			stdout: "",
			stderr: "",
			signal: null,
			...result,
		});
		try {
			const session = openJbCacheSession(baseInputs(root), environment());
			try {
				expect(session.persistent).toBe(false);
				expect(session.notice).toContain(reason);
				expect(session.lockFd).toBeUndefined();
			} finally {
				session.close();
			}
		} finally {
			flock.mockRestore();
		}
	});
});

describe("resolveJbIdentity", () => {
	it("returns the full version from stdout, ignoring the banner and runtime metadata", async () => {
		const identity = await resolveJbIdentity("jb", process.cwd(), async () => ({
			exitCode: 0,
			stdout:
				"JetBrains Inspect Code 2026.2\r\nRuntime: .NET 10.0.1\r\nVersion: 2026.2.3.1-eap.2\r\n",
		}));
		expect(identity).toBe("2026.2.3.1-eap.2");
	});

	it.each([
		["no explicit version", "JetBrains Inspect Code 2026.2.3.1\nRuntime: .NET 10.0.1", 0],
		["a malformed version", "Version: 2026.2.3.1 unexpected text", 0],
		["a version on the next line", "Version:\n2026.2.3.1", 0],
		["a failed probe with version output", "Version: 2026.2.3.1", 1],
	])("returns null for %s", async (_name, stdout, exitCode) => {
		expect(
			await resolveJbIdentity("jb", process.cwd(), async () => ({ stdout, exitCode })),
		).toBeNull();
	});

	it("returns null when the probe throws", async () => {
		expect(
			await resolveJbIdentity("jb", process.cwd(), async () => {
				throw new Error("spawn jb ENOENT");
			}),
		).toBeNull();
	});
});

const context = (rootDirectory: string): EngineContext => ({
	rootDirectory,
	languages: ["csharp"],
	frameworks: [],
	installedTools: { jb: true },
	config: {
		quality: { maxFunctionLoc: 80, maxFileLoc: 400, maxNesting: 5, maxParams: 6 },
		security: { audit: false, auditTimeout: 0 },
		lint: { typecheck: false, expoDoctor: false },
	},
});

describe("runJbLint with a persistent cache", () => {
	let root: string;
	let cachesRoot: string;
	const inspections = (): string[][] =>
		runSubprocessMock.mock.calls
			.map((call) => call[1] as string[])
			.filter((args) => args.includes("--format=Xml"));
	const cachesArgument = (args: string[]): string =>
		(args.find((value) => value.startsWith("--caches-home=")) as string).slice(
			"--caches-home=".length,
		);

	beforeEach(() => {
		root = fs.mkdtempSync(path.join(os.tmpdir(), "aislop-jbrun-"));
		cachesRoot = path.join(root, "caches");
		fs.writeFileSync(path.join(root, "App.sln"), "");
		runSubprocessMock.mockReset();
		vi.stubEnv("AISLOP_JB_CACHES_HOME", cachesRoot);
		vi.spyOn(console, "error").mockImplementation(() => {});
	});
	afterEach(async () => {
		vi.unstubAllEnvs();
		vi.restoreAllMocks();
		await removeFixtureDirectory(root);
	});

	const succeedWithReport = async (_command: string, args: string[]) => {
		if (args[1] === "--version")
			return { stdout: "Version: 2026.2.3.1\n", stderr: "", exitCode: 0 };
		const output = args.find((value) => value.startsWith("--output=")) as string;
		fs.writeFileSync(
			output.slice("--output=".length),
			'<Report><Issues><Project Name="App" /></Issues></Report>',
		);
		return { stdout: "", stderr: "", exitCode: 0 };
	};

	it("passes keyed caches and the Linux lock only to the writer, with a private report and build enabled", async () => {
		runSubprocessMock.mockImplementation(succeedWithReport);
		await runJbLint(context(root), { includeCsharp: true, includeCpp: false });
		const [args] = inspections();
		const caches = cachesArgument(args);
		expect(path.dirname(caches)).toBe(path.resolve(cachesRoot));
		expect(fs.existsSync(caches)).toBe(true);
		expect(args).not.toContain("--no-build");
		expect(args).not.toContain(`--output=${path.join(caches, "report.xml")}`);
		const writerOptions = runSubprocessMock.mock.calls.find((call) => call[1] === args)?.[2];
		expect(writerOptions?.inheritedFd).toEqual(
			process.platform === "linux" ? expect.any(Number) : undefined,
		);
		expect(writerOptions?.env).toEqual(
			process.platform === "linux"
				? { UseSharedCompilation: "false", MSBUILDDISABLENODEREUSE: "1" }
				: undefined,
		);
		expect(
			runSubprocessMock.mock.calls.find((call) => call[1][1] === "--version")?.[2],
		).not.toHaveProperty("inheritedFd");
	});

	it.skipIf(process.platform !== "linux")(
		"leaves a restored Linux cache intact if InspectCode times out",
		async () => {
			runSubprocessMock.mockImplementation(succeedWithReport);
			await runJbLint(context(root), { includeCsharp: true, includeCpp: false });
			const caches = cachesArgument(inspections()[0]);
			const marker = path.join(caches, "model.bin");
			fs.writeFileSync(marker, "x");
			runSubprocessMock.mockClear();
			runSubprocessMock.mockImplementation(async (command: string, args: string[]) => {
				if (args[1] === "--version") return succeedWithReport(command, args);
				throw new SubprocessTimeoutError("InspectCode timed out", "", "");
			});
			const result = await runJbLint(context(root), { includeCsharp: true, includeCpp: false });
			expect(result.failures[0]?.reason).toBe("InspectCode timed out");
			expect(inspections()).toHaveLength(1);
			expect(fs.readFileSync(marker, "utf8")).toBe("x");
		},
	);

	it("uses private caches and releases ownership when the keyed cache cannot be read", async ({
		onTestFinished,
	}) => {
		// Outside the scanned tree, so the cache-key walk does not list the keyed directory itself.
		const externalCachesRoot = fs.mkdtempSync(path.join(os.tmpdir(), "aislop-jbcaches-"));
		onTestFinished(() => removeFixtureDirectory(externalCachesRoot));
		vi.stubEnv("AISLOP_JB_CACHES_HOME", externalCachesRoot);
		runSubprocessMock.mockImplementation(succeedWithReport);
		await runJbLint(context(root), { includeCsharp: true, includeCpp: false });
		const keyedDirectory = path.join(externalCachesRoot, fs.readdirSync(externalCachesRoot)[0]);
		fs.writeFileSync(path.join(keyedDirectory, "model.bin"), "x");
		runSubprocessMock.mockClear();
		let unreadableReads = 0;
		const originalReaddirSync = fs.readdirSync.bind(fs) as (...readArguments: unknown[]) => unknown;
		const readSpy = vi.spyOn(fs, "readdirSync").mockImplementation(((
			...readArguments: unknown[]
		) => {
			if (readArguments[0] === keyedDirectory) {
				unreadableReads += 1;
				throw Object.assign(new Error("EACCES: permission denied"), { code: "EACCES" });
			}
			return originalReaddirSync(...readArguments);
		}) as typeof fs.readdirSync);
		try {
			await runJbLint(context(root), { includeCsharp: true, includeCpp: false });
		} finally {
			readSpy.mockRestore();
		}
		expect(unreadableReads).toBeGreaterThan(0);
		const [args] = inspections();
		expect(path.dirname(cachesArgument(args))).not.toBe(path.resolve(externalCachesRoot));
		expect(
			runSubprocessMock.mock.calls.find((call) => call[1] === args)?.[2].inheritedFd,
		).toBeUndefined();
		runSubprocessMock.mockClear();
		await runJbLint(context(root), { includeCsharp: true, includeCpp: false });
		expect(cachesArgument(inspections()[0])).toBe(keyedDirectory);
	});

	it("does not use the persistent cache for a C++-only inspection", async () => {
		runSubprocessMock.mockImplementation(succeedWithReport);
		await runJbLint(context(root), { includeCsharp: false, includeCpp: true });
		const [args] = inspections();
		expect(args).toContain("--no-build");
		expect(cachesArgument(args)).toMatch(/aislop-jb-/);
		expect(fs.existsSync(cachesRoot)).toBe(false);
	});

	it("discards findings from a complete report with an analyzer load error only on stderr", async () => {
		runSubprocessMock.mockImplementation(async (command: string, args: string[]) => {
			if (args[1] === "--version") return succeedWithReport(command, args);
			const output = args.find((value) => value.startsWith("--output=")) as string;
			fs.writeFileSync(
				output.slice("--output=".length),
				`<Report><IssueTypes><IssueType Id="CS0168" Severity="WARNING" /></IssueTypes>
				<Issues><Project Name="App"><Issue TypeId="CS0168" File="App.cs" Line="1"
				Message="unused variable" /></Project></Issues></Report>`,
			);
			return { stdout: "", stderr: "Roslyn error: analyzer failed to load", exitCode: 0 };
		});
		const result = await runJbLint(context(root), { includeCsharp: true, includeCpp: false });
		expect(result.failures).toHaveLength(1);
		expect(result.failures[0]?.reason).toContain("Roslyn error");
		expect(result.executions?.[0]?.analyzedProjects).toEqual([]);
		expect(result.diagnostics).toEqual([]);
	});

	it("wipes a restored cache and reruns once cold when the run fails", async () => {
		let inspection = 0;
		runSubprocessMock.mockImplementation(async (command: string, args: string[]) => {
			if (!args.includes("--format=Xml")) return succeedWithReport(command, args);
			inspection++;
			const caches = cachesArgument(args);
			if (inspection === 1) {
				fs.writeFileSync(path.join(caches, "model.bin"), "x");
				return succeedWithReport(command, args);
			}
			if (inspection === 2) {
				expect(fs.readdirSync(caches)).toContain("model.bin");
				throw new Error("jb subprocess failed");
			}
			expect(fs.readdirSync(caches)).toEqual([]);
			return succeedWithReport(command, args);
		});
		const warm = await runJbLint(context(root), { includeCsharp: true, includeCpp: false });
		expect(warm.failures).toEqual([]);
		const result = await runJbLint(context(root), { includeCsharp: true, includeCpp: false });
		expect(inspection).toBe(3);
		expect(result.failures).toEqual([]);
		expect(console.error).toHaveBeenCalledWith(expect.stringContaining("rerunning once cold"));
	});

	it("fails the cold retry when the second process writes no report after a rejected warm report", async () => {
		fs.mkdirSync(path.join(root, "App", "obj"), { recursive: true });
		fs.writeFileSync(path.join(root, "App", "App.csproj"), "<Project />");
		fs.writeFileSync(path.join(root, "App", "obj", "project.assets.json"), "{}");
		fs.writeFileSync(
			path.join(root, "App.sln"),
			'Project("{FAE04EC0-301F-11D3-BF4B-00C04F79EFBC}") = "App", "App\\App.csproj", "{11111111-1111-1111-1111-111111111111}"\nEndProject\n',
		);
		const strictContext: EngineContext = {
			...context(root),
			config: {
				...context(root).config,
				lint: {
					...context(root).config.lint,
					csharp: {
						projectEvaluation: true,
						jb: true,
						roslynator: false,
						jbSeverityFloor: "WARNING",
						jbExcludeTypes: [],
					},
				},
			},
		};
		let inspection = 0;
		runSubprocessMock.mockImplementation(async (command: string, args: string[]) => {
			if (!args.includes("--format=Xml")) return succeedWithReport(command, args);
			inspection++;
			const caches = cachesArgument(args);
			if (inspection === 1) {
				fs.writeFileSync(path.join(caches, "model.bin"), "x");
				const output = args.find((value) => value.startsWith("--output=")) as string;
				fs.writeFileSync(
					output.slice("--output=".length),
					'<Report><Issues><Project Name="App" /></Issues></Report>',
				);
				return { stdout: "Analyzing files\nInspecting App.csproj\n", stderr: "", exitCode: 0 };
			}
			if (inspection === 2) {
				// Restored run writes complete XML but omits project evidence for App.
				const output = args.find((value) => value.startsWith("--output=")) as string;
				fs.writeFileSync(
					output.slice("--output=".length),
					'<Report><Issues><Project Name="App" /></Issues></Report>',
				);
				return { stdout: "Analyzing files\n", stderr: "", exitCode: 0 };
			}
			// Cold retry prints progress, exits 1, and writes no XML.
			return { stdout: "Analyzing files\nInspecting App.csproj\n", stderr: "boom", exitCode: 1 };
		});
		const warm = await runJbLint(strictContext, { includeCsharp: true, includeCpp: false });
		expect(warm.failures).toEqual([]);
		const retry = await runJbLint(strictContext, { includeCsharp: true, includeCpp: false });
		expect(inspection).toBe(3);
		expect(retry.failures).toHaveLength(1);
		expect(retry.failures[0]?.reason).toContain("no report written");
	});

	it("does not rerun when a cold persistent run fails", async () => {
		runSubprocessMock.mockImplementation(async (_command: string, args: string[]) => {
			if (args[1] === "--version")
				return { stdout: "Version: 2026.2.3.1\n", stderr: "", exitCode: 0 };
			throw new Error("jb crashed");
		});
		const result = await runJbLint(context(root), { includeCsharp: true, includeCpp: false });
		expect(inspections()).toHaveLength(1);
		expect(result.failures).toHaveLength(1);
	});

	it.each([
		{
			input: "the jb version is unavailable",
			prepare: () => {
				runSubprocessMock.mockImplementation(async (command: string, args: string[]) => {
					if (args[1] === "--version") throw new Error("spawn jb ENOENT");
					return succeedWithReport(command, args);
				});
			},
			notice: "jb version could not be determined",
		},
		{
			input: "a cache-key config file cannot be read",
			prepare: () => {
				const configuration = path.join(root, ".editorconfig");
				fs.writeFileSync(configuration, "root = true\n");
				const { readFileSync } = fs;
				vi.spyOn(fs, "readFileSync").mockImplementation((file, options) => {
					if (file === configuration) throw new Error("ENOENT: .editorconfig");
					return readFileSync(file, options);
				});
			},
			notice: "ENOENT: .editorconfig",
		},
		{
			input: "a cache-key directory cannot be listed",
			prepare: () => {
				const directory = path.join(root, "optional-tools");
				fs.mkdirSync(directory);
				const { readdirSync } = fs;
				vi.spyOn(fs, "readdirSync").mockImplementation((target, options) => {
					if (target === directory) throw new Error("EACCES: optional-tools");
					return readdirSync(target, options);
				});
			},
			notice: "EACCES: optional-tools",
		},
		{
			input: "the persistent cache lock cannot be created",
			prepare: () => {
				const { openSync } = fs;
				vi.spyOn(fs, "openSync").mockImplementation((target, flags, mode) => {
					if (
						typeof target === "string" &&
						path.dirname(target) === cachesRoot &&
						target.endsWith(".lock") &&
						flags === (process.platform === "linux" ? "a" : "wx")
					) {
						throw Object.assign(new Error("EACCES: lock create denied"), { code: "EACCES" });
					}
					return openSync(target, flags, mode);
				});
			},
			notice: "EACCES: lock create denied",
			rootContents: [],
		},
	])("falls back to private caches when $input", async ({ prepare, notice, rootContents }) => {
		runSubprocessMock.mockImplementation(succeedWithReport);
		prepare();
		const result = await runJbLint(context(root), { includeCsharp: true, includeCpp: false });
		expect(result.failures).toEqual([]);
		const [args] = inspections();
		const caches = cachesArgument(args);
		expect(path.dirname(caches)).toBe(os.tmpdir());
		expect(fs.existsSync(caches)).toBe(false);
		expect(fs.existsSync(cachesRoot) ? fs.readdirSync(cachesRoot) : undefined).toEqual(
			rootContents,
		);
		expect(console.error).toHaveBeenCalledWith(expect.stringContaining(notice));
	});

	const contextWithProperties = (msbuildProperties: string[]): EngineContext => ({
		...context(root),
		config: {
			...context(root).config,
			lint: {
				...context(root).config.lint,
				csharp: {
					projectEvaluation: false,
					jb: true,
					roslynator: false,
					jbSeverityFloor: "WARNING",
					jbExcludeTypes: [],
					msbuildProperties,
				},
			},
		},
	});

	it("passes lint.csharp.msbuildProperties as repeated --properties: arguments", async () => {
		runSubprocessMock.mockImplementation(succeedWithReport);
		await runJbLint(contextWithProperties(["Configuration=Release", "Platform=x64"]), {
			includeCsharp: true,
			includeCpp: false,
		});
		const [args] = inspections();
		expect(args).toContain("--properties:Configuration=Release");
		expect(args).toContain("--properties:Platform=x64");
	});

	it("selects a different persistent --caches-home subdirectory when msbuildProperties changes", async () => {
		runSubprocessMock.mockImplementation(succeedWithReport);
		await runJbLint(contextWithProperties(["Configuration=Debug"]), {
			includeCsharp: true,
			includeCpp: false,
		});
		await runJbLint(contextWithProperties(["Configuration=Release"]), {
			includeCsharp: true,
			includeCpp: false,
		});
		const [firstArgs, secondArgs] = inspections();
		expect(cachesArgument(firstArgs)).not.toBe(cachesArgument(secondArgs));
	});

	it("passes no --properties by default", async () => {
		runSubprocessMock.mockImplementation(succeedWithReport);
		await runJbLint(context(root), { includeCsharp: true, includeCpp: false });
		expect(inspections()[0].some((value) => value.startsWith("--properties"))).toBe(false);
	});

	it("ignores the deleted AISLOP_JB_MSBUILD_PROPERTIES environment variable", async () => {
		runSubprocessMock.mockImplementation(succeedWithReport);
		await runJbLint(context(root), { includeCsharp: true, includeCpp: false });
		const baselineCaches = cachesArgument(inspections()[0]);
		runSubprocessMock.mockClear();
		vi.stubEnv("AISLOP_JB_MSBUILD_PROPERTIES", "Configuration=Release;Platform=x64");
		await runJbLint(context(root), { includeCsharp: true, includeCpp: false });
		const [args] = inspections();
		expect(args.some((value) => value.startsWith("--properties"))).toBe(false);
		expect(cachesArgument(args)).toBe(baselineCaches);
	});

	it("does not pass lint.csharp.msbuildProperties on a C++-only pass", async () => {
		runSubprocessMock.mockImplementation(succeedWithReport);
		await runJbLint(contextWithProperties(["Configuration=Release"]), {
			includeCsharp: false,
			includeCpp: true,
		});
		expect(inspections()[0].some((value) => value.startsWith("--properties"))).toBe(false);
	});
});
