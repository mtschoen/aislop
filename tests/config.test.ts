import { execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { DEFAULT_CONFIG } from "../src/config/defaults.js";
import {
	CONFIG_DIR,
	CONFIG_FILE,
	findConfigDir,
	loadConfig,
	resetConfigWarnings,
} from "../src/config/index.js";
import { recoverFromIssues } from "../src/config/recovery.js";
import { parseConfig } from "../src/config/schema.js";
import { removeFixtureDirectory } from "./helpers/remove-fixture-directory.js";
import { makeStandaloneTempDir } from "./helpers/standalone-temp.js";

const withStderr = (run: () => void): string => {
	const chunks: string[] = [];
	const originalWrite = process.stderr.write.bind(process.stderr);
	process.stderr.write = (chunk: unknown) => {
		chunks.push(String(chunk));
		return true;
	};
	try {
		run();
	} finally {
		process.stderr.write = originalWrite;
	}
	return chunks.join("");
};

beforeEach(() => {
	resetConfigWarnings();
});

// ─── parseConfig ──────────────────────────────────────────────────────────────

describe("parseConfig", () => {
	it.each([undefined, false, true])("issue 127: Python resolving opt-in %s", (value) => {
		const configuration = parseConfig({ security: { resolvePythonRequirements: value } });
		expect(configuration.security.resolvePythonRequirements).toBe(value ?? false);
	});
	it.each([undefined, false, true])(
		"issue 146: project evaluation forces missing-tool failure over %s",
		(failOnMissingTools) => {
			expect(
				parseConfig({
					lint: { csharp: { projectEvaluation: true } },
					ci: { failOnMissingTools },
				}).ci.failOnMissingTools,
			).toBe(true);
		},
	);
	it("defaults lint.jbTimeout to ten minutes and accepts a raised value", () => {
		expect(parseConfig({}).lint.jbTimeout).toBe(600000);
		expect(DEFAULT_CONFIG.lint.jbTimeout).toBe(600000);
		expect(parseConfig({ lint: { jbTimeout: 1800000 } }).lint.jbTimeout).toBe(1800000);
	});

	it("accepts the largest delay Node timers support for lint.jbTimeout", () => {
		expect(parseConfig({ lint: { jbTimeout: 2147483647 } }).lint.jbTimeout).toBe(2147483647);
	});

	it.each([0, -5, 1.5, "10m", 2147483648])(
		"rejects lint.jbTimeout = %j and keeps the default",
		(value) => {
			let result = parseConfig({});
			const stderr = withStderr(() => {
				result = parseConfig({ lint: { jbTimeout: value, typecheck: true } });
			});
			expect(result.lint.jbTimeout).toBe(600000);
			expect(result.lint.typecheck).toBe(true);
			expect(stderr).toContain("lint.jbTimeout");
		},
	);

	it("returns defaults when called with null", () => {
		const result = parseConfig(null);
		expect(result).toEqual(DEFAULT_CONFIG);
	});

	it("returns defaults when called with undefined", () => {
		const result = parseConfig(undefined);
		expect(result).toEqual(DEFAULT_CONFIG);
	});

	it("returns defaults when called with a non-object primitive", () => {
		expect(parseConfig("string")).toEqual(DEFAULT_CONFIG);
		expect(parseConfig(42)).toEqual(DEFAULT_CONFIG);
		expect(parseConfig(true)).toEqual(DEFAULT_CONFIG);
	});

	it("reports an invalid array root before using defaults", () => {
		let result = parseConfig({});
		const stderr = withStderr(() => {
			result = parseConfig([]);
		});

		expect(result).toEqual(DEFAULT_CONFIG);
		expect(stderr).toContain("(root) = []");
		expect(stderr).toContain("Using default configuration");
	});

	it("returns defaults when called with an empty object", () => {
		const result = parseConfig({});
		expect(result).toEqual(DEFAULT_CONFIG);
	});

	it("deep-merges a partial override — only quality.maxFunctionLoc changes", () => {
		const result = parseConfig({ quality: { maxFunctionLoc: 50 } });
		expect(result.quality.maxFunctionLoc).toBe(50);
		// Other quality fields keep their defaults
		expect(result.quality.maxFileLoc).toBe(DEFAULT_CONFIG.quality.maxFileLoc);
		expect(result.quality.maxNesting).toBe(DEFAULT_CONFIG.quality.maxNesting);
		expect(result.quality.maxParams).toBe(DEFAULT_CONFIG.quality.maxParams);
	});

	it("overrides multiple nested sections independently", () => {
		const result = parseConfig({
			quality: { maxFunctionLoc: 30, maxFileLoc: 200 },
			security: { audit: false },
		});
		expect(result.quality.maxFunctionLoc).toBe(30);
		expect(result.quality.maxFileLoc).toBe(200);
		expect(result.security.audit).toBe(false);
		// Untouched values stay at defaults
		expect(result.security.auditTimeout).toBe(DEFAULT_CONFIG.security.auditTimeout);
	});

	it("uses the default when ci.format is an invalid value", () => {
		const result = parseConfig({ ci: { format: "sarif" } });
		// "sarif" is not a valid format, so only that field uses its default.
		expect(result.ci.format).toBe("json");
		expect(result.ci.failBelow).toBe(DEFAULT_CONFIG.ci.failBelow);
	});

	it("keeps valid fields when one nested field is invalid", () => {
		let result = parseConfig({});
		const stderr = withStderr(() => {
			result = parseConfig({
				ci: { failBelow: 92, format: "sarif" },
				engines: { lint: false },
				exclude: ["generated"],
				quality: { maxFunctionLoc: 50 },
			});
		});

		expect(result.ci.format).toBe(DEFAULT_CONFIG.ci.format);
		expect(result.ci.failBelow).toBe(92);
		expect(result.engines.lint).toBe(false);
		expect(result.exclude).toEqual(["generated"]);
		expect(result.quality.maxFunctionLoc).toBe(50);
		expect(stderr).toContain("ci.format");
		expect(stderr).toContain(JSON.stringify("sarif"));
		expect(stderr).not.toContain("Using default configuration");
	});

	it("reports every rejected field by path and value", () => {
		let result = parseConfig({});
		const stderr = withStderr(() => {
			result = parseConfig({
				aiSlop: {
					hardcodedUserPath: {
						bannedRoots: ["example", "/home/example", "home/someone"],
					},
				},
				ci: { format: "sarif" },
				quality: { maxNesting: 0 },
			});
		});

		expect(result.aiSlop.hardcodedUserPath.bannedRoots).toEqual(["/home/example"]);
		expect(stderr).toContain('aiSlop.hardcodedUserPath.bannedRoots.0 = "example"');
		expect(stderr).toContain('aiSlop.hardcodedUserPath.bannedRoots.2 = "home/someone"');
		expect(stderr).toContain('ci.format = "sarif"');
		expect(stderr).toContain("quality.maxNesting = 0");
	});

	it("reports an unusual rejected value without throwing", () => {
		let result = parseConfig({});
		const stderr = withStderr(() => {
			result = parseConfig({ version: 1n });
		});

		expect(result.version).toBe(DEFAULT_CONFIG.version);
		expect(stderr).toContain("version = 1n");
	});

	it("overrides engine toggles", () => {
		const result = parseConfig({
			engines: { "ai-slop": false, architecture: true },
		});
		expect(result.engines["ai-slop"]).toBe(false);
		expect(result.engines.architecture).toBe(true);
		// Untouched engines stay at defaults
		expect(result.engines.format).toBe(DEFAULT_CONFIG.engines.format);
		expect(result.engines.lint).toBe(DEFAULT_CONFIG.engines.lint);
	});

	it("overrides scoring weights partially", () => {
		const result = parseConfig({
			scoring: { weights: { security: 3.0 } },
		});
		expect(result.scoring.weights.security).toBe(3.0);
		// Other weights keep defaults
		expect(result.scoring.weights.format).toBe(DEFAULT_CONFIG.scoring.weights.format);
	});

	it("uses the default for a rejected scoring weight", () => {
		let result = parseConfig({});
		const stderr = withStderr(() => {
			result = parseConfig({
				scoring: { weights: { format: 2, lint: "heavy" } },
			});
		});

		expect(result.scoring.weights.format).toBe(2);
		expect(result.scoring.weights.lint).toBe(DEFAULT_CONFIG.scoring.weights.lint);
		expect(stderr).toContain('scoring.weights.lint = "heavy"');
	});

	it("overrides scoring thresholds", () => {
		const result = parseConfig({
			scoring: { thresholds: { good: 90, ok: 60 } },
		});
		expect(result.scoring.thresholds.good).toBe(90);
		expect(result.scoring.thresholds.ok).toBe(60);
	});

	it("preserves version when specified", () => {
		const result = parseConfig({ version: 2 });
		expect(result.version).toBe(2);
	});

	it("defaults Expo Doctor to disabled unless explicitly enabled", () => {
		expect(parseConfig({}).lint.expoDoctor).toBe(false);
		expect(parseConfig({ lint: { expoDoctor: true } }).lint.expoDoctor).toBe(true);
	});

	it("defaults csharp lint to jb+roslynator both on, WARNING floor, InconsistentNaming excluded", () => {
		const cfg = parseConfig({});
		expect(cfg.lint.csharp.projectEvaluation).toBe(false);
		expect(cfg.lint.csharp.jb).toBe(true);
		expect(cfg.lint.csharp.roslynator).toBe(true);
		expect(cfg.lint.csharp.jbSeverityFloor).toBe("WARNING");
		expect(cfg.lint.csharp.jbExcludeTypes).toEqual(["InconsistentNaming"]);
		expect(cfg.lint.csharp.jbProjects).toBeUndefined();
		expect(cfg.lint.csharp.msbuildProperties).toEqual([]);
	});

	it("preserves valid lint.csharp.msbuildProperties entries", () => {
		const properties = [
			"Configuration=Release",
			"Platform=x64",
			"NuGetLockFilePath=obj/packages.lock.json",
			"TreatWarningsAsErrors=",
		];
		const cfg = parseConfig({ lint: { csharp: { msbuildProperties: properties } } });
		expect(cfg.lint.csharp.msbuildProperties).toEqual(properties);
	});

	it("drops invalid lint.csharp.msbuildProperties entries with a warning and keeps valid siblings", () => {
		let cfg: ReturnType<typeof parseConfig> | undefined;
		const stderr = withStderr(() => {
			cfg = parseConfig({
				engines: { format: false },
				lint: {
					csharp: {
						msbuildProperties: [
							"Configuration=Release",
							"",
							"Release",
							"=Release",
							"--no-build",
							"Configuration=Release;Platform=x64",
							"Platform=x64",
						],
					},
				},
			});
		});
		expect(cfg?.engines.format).toBe(false);
		expect(cfg?.lint.csharp.msbuildProperties).toEqual(["Configuration=Release", "Platform=x64"]);
		expect(stderr).toContain("lint.csharp.msbuildProperties");
	});

	it("requires explicit opt-in before evaluating C# project files", () => {
		expect(
			parseConfig({ lint: { csharp: { projectEvaluation: true } } }).lint.csharp.projectEvaluation,
		).toBe(true);
	});

	it("lets csharp lint be overridden (roslynator off, floor lowered)", () => {
		const cfg = parseConfig({
			lint: { csharp: { roslynator: false, jbSeverityFloor: "SUGGESTION" } },
		});
		expect(cfg.lint.csharp.roslynator).toBe(false);
		expect(cfg.lint.csharp.jb).toBe(true); // untouched default
		expect(cfg.lint.csharp.jbSeverityFloor).toBe("SUGGESTION");
	});

	it("defaults C# formatting to the whitespace subcommand only", () => {
		expect(parseConfig({}).format.csharp.subcommands).toEqual(["whitespace"]);
		expect(DEFAULT_CONFIG.format.csharp.subcommands).toEqual(["whitespace"]);
	});

	it("accepts any list of known dotnet format subcommands", () => {
		const cfg = parseConfig({
			format: { csharp: { subcommands: ["whitespace", "style", "analyzers"] } },
		});
		expect(cfg.format.csharp.subcommands).toEqual(["whitespace", "style", "analyzers"]);
	});

	it("rejects an unknown dotnet format subcommand naming the offending value", () => {
		expect(() =>
			parseConfig({ format: { csharp: { subcommands: ["whitespace", "styel"] } } }),
		).toThrow(
			/format\.csharp\.subcommands: unknown subcommand "styel"; expected a non-empty list of whitespace, style, analyzers/,
		);
	});

	it("rejects a subcommands value that is not a non-empty list", () => {
		for (const subcommands of ["style", []]) {
			expect(() => parseConfig({ format: { csharp: { subcommands } } })).toThrow(
				/expected a non-empty list/,
			);
		}
	});

	it("provides cpp lint defaults and honors overrides", () => {
		expect(parseConfig({}).lint.cpp).toEqual({
			cppcheck: true,
			clangTidy: true,
			cppcheckEnable: "warning,performance,portability",
			jb: false,
			jbSeverityFloor: "WARNING",
			jbExcludeTypes: [],
		});
		const overridden = parseConfig({ lint: { cpp: { cppcheckEnable: "all" } } });
		expect(overridden.lint.cpp.cppcheckEnable).toBe("all");
		expect(overridden.lint.cpp.cppcheck).toBe(true); // other defaults preserved
	});

	it("defaults cpp jb to off, WARNING floor, empty excludes", () => {
		const cfg = parseConfig({});
		expect(cfg.lint.cpp.jb).toBe(false);
		expect(cfg.lint.cpp.jbSeverityFloor).toBe("WARNING");
		expect(cfg.lint.cpp.jbExcludeTypes).toEqual([]);
		expect(cfg.lint.cpp.jbProjects).toBeUndefined();
	});
});

// ─── parseConfig: entries missing a required key ──────────────────────────────

describe("parseConfig recovery of entries that cannot be repaired", () => {
	it("drops only an override missing its required files key and keeps every other setting", () => {
		let result: ReturnType<typeof parseConfig> | undefined;
		const stderr = withStderr(() => {
			result = parseConfig({
				engines: { format: false },
				quality: { maxFunctionLoc: 5 },
				overrides: [{ engines: { lint: false } }],
			});
		});

		expect(result?.engines.format).toBe(false);
		expect(result?.quality.maxFunctionLoc).toBe(5);
		expect(result?.overrides).toEqual([]);
		expect(stderr).toContain("overrides.0.files");
		expect(stderr).toContain("overrides.0");
		expect(stderr).not.toContain("Using default configuration");
	});

	it.each([
		{ id: "issue-89-missing-files", middle: { quality: { maxFunctionLoc: 20 } } },
		{ id: "issue-89-undefined-entry", middle: undefined },
	])(
		"keeps the valid overrides on either side of one that cannot be parsed ($id)",
		({ middle }) => {
			let result: ReturnType<typeof parseConfig> | undefined;
			withStderr(() => {
				result = parseConfig({
					overrides: [
						{ files: ["a/**"], quality: { maxFunctionLoc: 10 } },
						middle,
						{ files: ["c/**"], quality: { maxFunctionLoc: 30 } },
					],
				});
			});

			expect(result?.overrides.map((override) => override.files)).toEqual([["a/**"], ["c/**"]]);
		},
	);

	it("drops an override whose files list is emptied by invalid patterns, not the whole file", () => {
		let result: ReturnType<typeof parseConfig> | undefined;
		const stderr = withStderr(() => {
			result = parseConfig({
				quality: { maxFunctionLoc: 5 },
				overrides: [{ files: [""] }, { files: ["kept/**"] }],
			});
		});

		expect(result?.quality.maxFunctionLoc).toBe(5);
		expect(result?.overrides.map((override) => override.files)).toEqual([["kept/**"]]);
		expect(stderr).not.toContain("Using default configuration");
	});
});

describe("recoverFromIssues", () => {
	it("removes an array element once when several issues point at the same entry", () => {
		const issues = [
			{ message: "first problem", path: ["exclude", 1] },
			{ message: "second problem", path: ["exclude", 1] },
		];

		const recovery = recoverFromIssues({ exclude: ["a", "b", "c"] }, issues);

		expect(recovery.input).toEqual({ exclude: ["a", "c"] });
	});

	it("removes a list entry once when two of its keys are missing", () => {
		const issues = [
			{ message: "files missing", path: ["overrides", 0, "files"] },
			{ message: "other missing", path: ["overrides", 0, "other"] },
		];
		const input = { overrides: [{ id: 1 }, { id: 2 }, { id: 3 }] };

		const stderr = withStderr(() => {
			expect(recoverFromIssues(input, issues).input).toEqual({
				overrides: [{ id: 2 }, { id: 3 }],
			});
		});

		expect(stderr).toContain("overrides.0");
	});
});

// ─── aiSlop.hardcodedUserPath.bannedRoots ─────────────────────────────────────

describe("parseConfig bannedRoots validation", () => {
	it("defaults bannedRoots to an empty array", () => {
		expect(parseConfig({}).aiSlop.hardcodedUserPath.bannedRoots).toEqual([]);
	});

	it.each([
		["/home/example", "POSIX"],
		[String.raw`C:\Users\example`, "Windows drive (backslash)"],
		["C:/Users/example", "Windows drive (forward slash)"],
		[String.raw`\\server\profiles\alice`, "UNC"],
	])("accepts an absolute root: %s (%s)", (root) => {
		const cfg = parseConfig({ aiSlop: { hardcodedUserPath: { bannedRoots: [root] } } });
		expect(cfg.aiSlop.hardcodedUserPath.bannedRoots).toEqual([root]);
	});

	it.each([
		["alice", "bare word"],
		["home/alice", "relative path"],
		["", "empty string"],
		["./relative", "dot-relative path"],
	])("rejects a non-absolute root (%s: %s) with a visible message", (root) => {
		let cfg = parseConfig({});
		const stderr = withStderr(() => {
			cfg = parseConfig({ aiSlop: { hardcodedUserPath: { bannedRoots: [root] } } });
		});

		expect(cfg.aiSlop.hardcodedUserPath.bannedRoots).toEqual([]);
		expect(stderr).toContain("Invalid aislop configuration");
		expect(stderr).toContain("bannedRoots");
		expect(stderr).toContain(JSON.stringify(root));
		expect(stderr).not.toContain("Using default configuration");
	});

	it("defaults allowedPlaceholders to an empty list", () => {
		expect(parseConfig({}).aiSlop.hardcodedUserPath.allowedPlaceholders).toEqual([]);
	});

	it("accepts plain allowedPlaceholders segments", () => {
		const cfg = parseConfig({
			aiSlop: { hardcodedUserPath: { allowedPlaceholders: ["fixture-user", "Other"] } },
		});
		expect(cfg.aiSlop.hardcodedUserPath.allowedPlaceholders).toEqual(["fixture-user", "Other"]);
	});

	it.each([
		["a POSIX separator", "home/fixture"],
		["a trailing POSIX separator", "fixture/"],
		["a Windows separator", "C:\\Users"],
		["a leading Windows separator", "\\fixture"],
		["an empty string", ""],
	])("rejects an allowedPlaceholders entry with %s", (_, entry) => {
		let cfg = parseConfig({});
		const stderr = withStderr(() => {
			cfg = parseConfig({ aiSlop: { hardcodedUserPath: { allowedPlaceholders: [entry] } } });
		});

		expect(cfg.aiSlop.hardcodedUserPath.allowedPlaceholders).toEqual([]);
		expect(stderr).toContain("Invalid aislop configuration");
		expect(stderr).toContain("allowedPlaceholders");
	});
});

// ─── DEFAULT_CONFIG ────────────────────────────────────────────────────────────

describe("DEFAULT_CONFIG", () => {
	it("has version 1", () => {
		expect(DEFAULT_CONFIG.version).toBe(1);
	});

	it("has all engines defined", () => {
		const engines = DEFAULT_CONFIG.engines;
		expect(engines.format).toBe(true);
		expect(engines.lint).toBe(true);
		expect(engines["code-quality"]).toBe(true);
		expect(engines["ai-slop"]).toBe(true);
		expect(engines.architecture).toBe(false); // disabled by default
		expect(engines.security).toBe(true);
	});

	it("has sensible quality limits", () => {
		expect(DEFAULT_CONFIG.quality.maxFunctionLoc).toBeGreaterThan(0);
		expect(DEFAULT_CONFIG.quality.maxFileLoc).toBeGreaterThan(0);
		expect(DEFAULT_CONFIG.quality.maxNesting).toBeGreaterThan(0);
		expect(DEFAULT_CONFIG.quality.maxParams).toBeGreaterThan(0);
	});

	it("has scoring weights for all engines", () => {
		const weights = DEFAULT_CONFIG.scoring.weights;
		expect(weights.format).toBeDefined();
		expect(weights.lint).toBeDefined();
		expect(weights["code-quality"]).toBeDefined();
		expect(weights["ai-slop"]).toBeDefined();
		expect(weights.security).toBeDefined();
	});

	it("security has higher weight than format", () => {
		expect(DEFAULT_CONFIG.scoring.weights.security).toBeGreaterThan(
			DEFAULT_CONFIG.scoring.weights.format,
		);
	});

	it("uses balanced ai-slop weighting by default", () => {
		expect(DEFAULT_CONFIG.scoring.weights["ai-slop"]).toBe(1.0);
		expect(DEFAULT_CONFIG.scoring.weights["ai-slop"]).toBe(
			DEFAULT_CONFIG.scoring.weights.architecture,
		);
		expect(DEFAULT_CONFIG.scoring.weights.security).toBeGreaterThan(
			DEFAULT_CONFIG.scoring.weights["ai-slop"],
		);
	});

	it("thresholds are ordered: ok < good", () => {
		expect(DEFAULT_CONFIG.scoring.thresholds.ok).toBeLessThan(
			DEFAULT_CONFIG.scoring.thresholds.good,
		);
	});

	it("ci format is json by default", () => {
		expect(DEFAULT_CONFIG.ci.format).toBe("json");
	});

	it("ci failBelow defaults to the public quality gate", () => {
		expect(DEFAULT_CONFIG.ci.failBelow).toBe(70);
	});

	it("keeps Expo Doctor disabled by default", () => {
		expect(DEFAULT_CONFIG.lint.expoDoctor).toBe(false);
	});
});

// ─── loadConfig / findConfigDir ────────────────────────────────────────────────

describe("findConfigDir", () => {
	let tmpDir: string;

	beforeEach(() => {
		tmpDir = makeStandaloneTempDir("aislop-test-");
	});

	afterEach(async () => {
		await removeFixtureDirectory(tmpDir);
	});

	it("returns null when no .aislop directory exists", () => {
		const result = findConfigDir(tmpDir, tmpDir);
		expect(result).toBeNull();
	});

	it("finds .aislop in the given directory", () => {
		const aislopDir = path.join(tmpDir, CONFIG_DIR);
		fs.mkdirSync(aislopDir);
		const result = findConfigDir(tmpDir, tmpDir);
		expect(result).toBe(aislopDir);
	});

	it("finds .aislop in a parent directory", () => {
		const aislopDir = path.join(tmpDir, CONFIG_DIR);
		fs.mkdirSync(aislopDir);
		const nestedDir = path.join(tmpDir, "src", "lib");
		fs.mkdirSync(nestedDir, { recursive: true });
		const result = findConfigDir(nestedDir, tmpDir);
		expect(result).toBe(aislopDir);
	});

	it("does not match a file named .aislop (must be a directory)", () => {
		// create a file named .aislop instead of a directory
		fs.writeFileSync(path.join(tmpDir, CONFIG_DIR), "not a dir");
		const result = findConfigDir(tmpDir, tmpDir);
		expect(result).toBeNull();
	});
});

describe("loadConfig", () => {
	let tmpDir: string;

	beforeEach(() => {
		tmpDir = makeStandaloneTempDir("aislop-config-test-");
	});

	afterEach(async () => {
		await removeFixtureDirectory(tmpDir);
	});

	it("returns DEFAULT_CONFIG when no .aislop directory exists", () => {
		const result = loadConfig(tmpDir);
		expect(result).toEqual(DEFAULT_CONFIG);
	});

	it("returns DEFAULT_CONFIG when .aislop dir exists but config.yml is absent", () => {
		fs.mkdirSync(path.join(tmpDir, CONFIG_DIR));
		const result = loadConfig(tmpDir);
		expect(result).toEqual(DEFAULT_CONFIG);
	});

	it("loads and merges a valid config.yml", () => {
		const aislopDir = path.join(tmpDir, CONFIG_DIR);
		fs.mkdirSync(aislopDir);
		fs.writeFileSync(
			path.join(aislopDir, CONFIG_FILE),
			"quality:\n  maxFunctionLoc: 40\n",
			"utf-8",
		);
		const result = loadConfig(tmpDir);
		expect(result.quality.maxFunctionLoc).toBe(40);
		// Defaults preserved for other fields
		expect(result.quality.maxFileLoc).toBe(DEFAULT_CONFIG.quality.maxFileLoc);
	});

	it("returns DEFAULT_CONFIG when config.yml contains invalid YAML", () => {
		const aislopDir = path.join(tmpDir, CONFIG_DIR);
		fs.mkdirSync(aislopDir);
		fs.writeFileSync(path.join(aislopDir, CONFIG_FILE), "{ invalid yaml: [", "utf-8");
		let result = DEFAULT_CONFIG;
		const stderr = withStderr(() => {
			result = loadConfig(tmpDir);
		});

		expect(result).toEqual(DEFAULT_CONFIG);
		expect(stderr).toContain(`Failed to parse ${path.join(aislopDir, CONFIG_FILE)}`);
		expect(stderr).toContain("Using default configuration");
	});

	it("reports an unknown dotnet format subcommand and falls back to defaults", () => {
		const aislopDir = path.join(tmpDir, CONFIG_DIR);
		fs.mkdirSync(aislopDir);
		fs.writeFileSync(
			path.join(aislopDir, CONFIG_FILE),
			"format:\n  csharp:\n    subcommands: [styel]\n",
			"utf-8",
		);
		const written: string[] = [];
		const spy = vi.spyOn(process.stderr, "write").mockImplementation((chunk) => {
			written.push(String(chunk));
			return true;
		});
		try {
			expect(loadConfig(tmpDir)).toEqual(DEFAULT_CONFIG);
		} finally {
			spy.mockRestore();
		}
		expect(written.join("")).toContain('unknown subcommand "styel"');
	});

	it("loads format.csharp.subcommands from config.yml", () => {
		const aislopDir = path.join(tmpDir, CONFIG_DIR);
		fs.mkdirSync(aislopDir);
		fs.writeFileSync(
			path.join(aislopDir, CONFIG_FILE),
			"format:\n  csharp:\n    subcommands: [whitespace, style, analyzers]\n",
			"utf-8",
		);
		expect(loadConfig(tmpDir).format.csharp.subcommands).toEqual([
			"whitespace",
			"style",
			"analyzers",
		]);
	});

	it("returns DEFAULT_CONFIG when config.yml is empty", () => {
		const aislopDir = path.join(tmpDir, CONFIG_DIR);
		fs.mkdirSync(aislopDir);
		fs.writeFileSync(path.join(aislopDir, CONFIG_FILE), "", "utf-8");
		const result = loadConfig(tmpDir);
		expect(result).toEqual(DEFAULT_CONFIG);
	});

	it("loads ci override from config.yml", () => {
		const aislopDir = path.join(tmpDir, CONFIG_DIR);
		fs.mkdirSync(aislopDir);
		fs.writeFileSync(
			path.join(aislopDir, CONFIG_FILE),
			"ci:\n  format: json\n  failBelow: 70\n",
			"utf-8",
		);
		const result = loadConfig(tmpDir);
		expect(result.ci.format).toBe("json");
		expect(result.ci.failBelow).toBe(70);
	});

	it("keeps valid fields from a file containing one invalid field", () => {
		const aislopDir = path.join(tmpDir, CONFIG_DIR);
		fs.mkdirSync(aislopDir);
		fs.writeFileSync(
			path.join(aislopDir, CONFIG_FILE),
			[
				"ci:",
				"  failBelow: 92",
				"  format: sarif",
				"engines:",
				"  lint: false",
				"exclude:",
				"  - generated",
				"quality:",
				"  maxFunctionLoc: 50",
			].join("\n"),
			"utf-8",
		);

		let result = DEFAULT_CONFIG;
		const stderr = withStderr(() => {
			result = loadConfig(tmpDir);
		});

		expect(result.ci.format).toBe(DEFAULT_CONFIG.ci.format);
		expect(result.ci.failBelow).toBe(92);
		expect(result.engines.lint).toBe(false);
		expect(result.exclude).toEqual(["generated"]);
		expect(result.quality.maxFunctionLoc).toBe(50);
		expect(stderr).toContain('ci.format = "sarif"');
	});

	it("reports a non-finite rejected value from a config file", () => {
		const aislopDir = path.join(tmpDir, CONFIG_DIR);
		fs.mkdirSync(aislopDir);
		fs.writeFileSync(
			path.join(aislopDir, CONFIG_FILE),
			"quality:\n  maxNesting: .nan\nci:\n  failBelow: 92\n",
			"utf-8",
		);

		let result = DEFAULT_CONFIG;
		const stderr = withStderr(() => {
			result = loadConfig(tmpDir);
		});

		expect(result.quality.maxNesting).toBe(DEFAULT_CONFIG.quality.maxNesting);
		expect(result.ci.failBelow).toBe(92);
		expect(stderr).toContain("quality.maxNesting = NaN");
	});

	it.each([
		["array", "- item\n", '["item"]'],
		["scalar", "42\n", "42"],
		["null", "null\n", "null"],
	])("reports an invalid %s config root by path and value", (_, contents, displayedValue) => {
		const aislopDir = path.join(tmpDir, CONFIG_DIR);
		fs.mkdirSync(aislopDir);
		fs.writeFileSync(path.join(aislopDir, CONFIG_FILE), contents, "utf-8");

		let result = parseConfig({ version: 2 });
		const stderr = withStderr(() => {
			result = loadConfig(tmpDir);
		});

		expect(result).toEqual(DEFAULT_CONFIG);
		expect(stderr).toContain(`(root) = ${displayedValue}`);
		expect(stderr).toContain("Using default configuration");
	});

	it("allows nested package config to extend a shared config above the package root", () => {
		execFileSync("git", ["init"], { cwd: tmpDir, stdio: "ignore" });
		const sharedAislopDir = path.join(tmpDir, "packages", CONFIG_DIR);
		const packageAislopDir = path.join(tmpDir, "packages", "payments", CONFIG_DIR);
		fs.mkdirSync(sharedAislopDir, { recursive: true });
		fs.mkdirSync(packageAislopDir, { recursive: true });
		fs.writeFileSync(
			path.join(sharedAislopDir, "base.yml"),
			"ci:\n  failBelow: 80\nquality:\n  maxFunctionLoc: 45\n",
			"utf-8",
		);
		fs.writeFileSync(
			path.join(packageAislopDir, CONFIG_FILE),
			"extends: ../../.aislop/base.yml\nci:\n  format: json\n",
			"utf-8",
		);

		const result = loadConfig(path.join(tmpDir, "packages", "payments"));

		expect(result.ci.failBelow).toBe(80);
		expect(result.ci.format).toBe("json");
		expect(result.quality.maxFunctionLoc).toBe(45);
	});

	it("re-evaluates extended configuration when a parent is repaired in the same process", () => {
		execFileSync("git", ["init"], { cwd: tmpDir, stdio: "ignore" });
		const aislopDir = path.join(tmpDir, CONFIG_DIR);
		fs.mkdirSync(aislopDir, { recursive: true });
		const parentPath = path.join(tmpDir, "base.yml");
		fs.writeFileSync(parentPath, "quality:\n  maxFileLoc: broken\n", "utf-8");
		fs.writeFileSync(
			path.join(aislopDir, CONFIG_FILE),
			"extends: ../base.yml\nci:\n  format: json\n",
			"utf-8",
		);

		const initial = loadConfig(tmpDir);
		expect(initial.quality.maxFileLoc).toBe(DEFAULT_CONFIG.quality.maxFileLoc);

		fs.writeFileSync(parentPath, "quality:\n  maxFileLoc: 123\n", "utf-8");
		const repaired = loadConfig(tmpDir);
		expect(repaired.quality.maxFileLoc).toBe(123);
	});

	it("loads extended configuration when a previously missing parent is created in the same process", () => {
		execFileSync("git", ["init"], { cwd: tmpDir, stdio: "ignore" });
		const aislopDir = path.join(tmpDir, CONFIG_DIR);
		fs.mkdirSync(aislopDir, { recursive: true });
		const parentPath = path.join(tmpDir, "base.yml");
		fs.writeFileSync(
			path.join(aislopDir, CONFIG_FILE),
			"extends: ../base.yml\nci:\n  format: json\n",
			"utf-8",
		);

		const initial = loadConfig(tmpDir);
		expect(initial).toEqual(DEFAULT_CONFIG);

		fs.writeFileSync(parentPath, "quality:\n  maxFileLoc: 123\n", "utf-8");
		const created = loadConfig(tmpDir);
		expect(created.quality.maxFileLoc).toBe(123);
	});
});
