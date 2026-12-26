import { createHash, randomBytes } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { mapWithConcurrencyLimit } from "../../utils/concurrency.js";
import { runSubprocess } from "../../utils/subprocess.js";
import { findRestoreEvidencePath } from "../dotnet-targets.js";
import { runEngineMsbuildPass } from "../msbuild-serial.js";
import type { Diagnostic, DotnetAuditRecord, EngineContext } from "../types.js";
import { pruneExpiredDotnetAuditCacheEntries } from "./audit-dotnet-cache-prune.js";
import { replaceScanRoot, scanRootSpellings } from "./audit-dotnet-cache-root.js";
import { type AuditOutcome, warnWhenIncomplete } from "./audit-shared.js";
import { isRecord } from "./audit-value.js";

// Fork-only module: opt-in filesystem result cache for per-project .NET NuGet
// dependency audits (`dotnet list <project.csproj> package --no-restore
// --vulnerable --include-transitive --format json`).
//
// Default (AISLOP_AUDIT_CACHE_HOME unset): zero subprocesses, disk I/O, or
// metadata added. With AISLOP_AUDIT_CACHE_HOME set, successful completed runs
// are stored atomically at `<cacheDir>/<sha256>.json` and reused while younger
// than AISLOP_AUDIT_CACHE_TTL_HOURS (default 24). A run that writes entries also
// removes the expired ones.

const DOTNET_AUDIT_CACHE_HOME_VARIABLE = "AISLOP_AUDIT_CACHE_HOME";
const DOTNET_AUDIT_CACHE_TTL_HOURS_VARIABLE = "AISLOP_AUDIT_CACHE_TTL_HOURS";
const DEFAULT_DOTNET_AUDIT_CACHE_TTL_HOURS = 24;
const DOTNET_AUDIT_CACHE_SCHEMA_VERSION = "2";
const MS_PER_HOUR = 60 * 60 * 1000;
const RETRYABLE_RENAME_CODES = new Set(["EPERM", "EACCES", "EBUSY"]);
const MAXIMUM_RENAME_ATTEMPTS = 4;

interface DotnetAuditCacheConfig {
	directory: string;
	ttlMs: number;
}

interface DotnetAuditCacheHit {
	stdout: string;
	rootDirectory: string;
	ageMs: number;
}

interface DotnetAuditCacheEntryInput {
	cachedAt: number;
	rootDirectory: string;
	stdout: string;
}

const warnCache = (message: string): void => {
	process.stderr.write(`aislop: warning: ${message}\n`);
};

export const resolveDotnetAuditCacheConfig = (
	environment: NodeJS.ProcessEnv = process.env,
): DotnetAuditCacheConfig | null => {
	const configuredHome = environment[DOTNET_AUDIT_CACHE_HOME_VARIABLE]?.trim();
	if (!configuredHome) return null;

	const rawTtl = environment[DOTNET_AUDIT_CACHE_TTL_HOURS_VARIABLE]?.trim();
	let ttlHours = DEFAULT_DOTNET_AUDIT_CACHE_TTL_HOURS;
	if (rawTtl !== undefined && rawTtl !== "") {
		const parsed = Number(rawTtl);
		if (!Number.isFinite(parsed) || parsed <= 0) {
			warnCache(
				`${DOTNET_AUDIT_CACHE_TTL_HOURS_VARIABLE} must be a positive number (got ${JSON.stringify(rawTtl)}); running .NET dependency audit without cache.`,
			);
			return null;
		}
		ttlHours = parsed;
	}

	return {
		directory: path.resolve(configuredHome),
		ttlMs: ttlHours * MS_PER_HOUR,
	};
};

export const resolveDotnetVersion = async (
	rootDirectory: string,
	timeout: number,
	run: typeof runSubprocess = runSubprocess,
): Promise<string | null> => {
	try {
		const result = await run("dotnet", ["--version"], { cwd: rootDirectory, timeout });
		if (result.exitCode === 0) {
			const line = result.stdout
				.split(/\r?\n/)
				.map((entry) => entry.trim())
				.find((entry) => entry.length > 0);
			if (line) return line;
		}
	} catch {
		// Handled by the warning and fallback below.
	}
	warnCache(
		`could not determine dotnet SDK version for ${DOTNET_AUDIT_CACHE_HOME_VARIABLE}; running .NET dependency audit without cache.`,
	);
	return null;
};

export const computeDotnetAuditCacheKey = (
	rootDirectory: string,
	project: string,
	dotnetVersion: string,
): string | null => {
	const csprojPath = path.resolve(rootDirectory, project);
	const assetsPath = findRestoreEvidencePath(csprojPath, rootDirectory);
	if (!assetsPath) return null;

	let assetsText: string;
	try {
		assetsText = fs.readFileSync(assetsPath, "utf8");
	} catch {
		return null;
	}

	const hash = createHash("sha256");
	const addText = (label: string, value: string): void => {
		const bytes = Buffer.from(value, "utf8");
		hash.update(`${label}\0${bytes.length}\0`);
		hash.update(bytes);
		hash.update("\0");
	};
	addText("schema", DOTNET_AUDIT_CACHE_SCHEMA_VERSION);
	addText("dotnetVersion", dotnetVersion);
	addText("project", project);
	addText("assets", replaceScanRoot(assetsText, scanRootSpellings(rootDirectory)));
	return hash.digest("hex");
};

export const readDotnetAuditCacheEntry = (
	directory: string,
	key: string,
	ttlMs: number,
	nowMs: number,
	isValidReport: (text: string) => boolean,
): DotnetAuditCacheHit | null => {
	const entryPath = path.join(directory, `${key}.json`);
	let raw: string;
	try {
		raw = fs.readFileSync(entryPath, "utf8");
	} catch {
		return null;
	}

	let parsed: unknown;
	try {
		parsed = JSON.parse(raw);
	} catch {
		return null;
	}
	if (!isRecord(parsed)) return null;
	if (parsed.schemaVersion !== DOTNET_AUDIT_CACHE_SCHEMA_VERSION) return null;
	if (typeof parsed.cachedAt !== "number" || !Number.isFinite(parsed.cachedAt)) return null;
	if (typeof parsed.rootDirectory !== "string" || parsed.rootDirectory.length === 0) return null;
	if (typeof parsed.stdout !== "string") return null;

	const ageMs = nowMs - parsed.cachedAt;
	if (ageMs < 0 || ageMs >= ttlMs) return null;
	if (!isValidReport(parsed.stdout)) return null;

	return {
		stdout: parsed.stdout,
		rootDirectory: parsed.rootDirectory,
		ageMs,
	};
};

const hasReadableJsonFile = (filePath: string): boolean => {
	try {
		JSON.parse(fs.readFileSync(filePath, "utf8"));
		return true;
	} catch {
		return false;
	}
};

const removeTempQuietly = (filePath: string): void => {
	try {
		fs.rmSync(filePath, { force: true });
	} catch {
		// Best-effort cleanup of temp file.
	}
};

const renameWithContentionFallback = (tempPath: string, targetPath: string): boolean => {
	for (let attempt = 1; attempt <= MAXIMUM_RENAME_ATTEMPTS; attempt++) {
		try {
			fs.renameSync(tempPath, targetPath);
			return true;
		} catch (error) {
			const code = (error as NodeJS.ErrnoException).code;
			if (!code || !RETRYABLE_RENAME_CODES.has(code)) throw error;
			if (attempt === MAXIMUM_RENAME_ATTEMPTS) {
				if (hasReadableJsonFile(targetPath)) return false;
				throw error;
			}
		}
	}
	return false;
};

export const writeDotnetAuditCacheEntry = (
	directory: string,
	key: string,
	entry: DotnetAuditCacheEntryInput,
): void => {
	const targetPath = path.join(directory, `${key}.json`);
	const tempPath = path.join(
		directory,
		`.${key}.${process.pid}.${randomBytes(6).toString("hex")}.tmp`,
	);
	const payload = JSON.stringify({
		schemaVersion: DOTNET_AUDIT_CACHE_SCHEMA_VERSION,
		cachedAt: entry.cachedAt,
		rootDirectory: entry.rootDirectory,
		stdout: entry.stdout,
	});
	try {
		fs.mkdirSync(directory, { recursive: true });
		fs.writeFileSync(tempPath, payload, "utf8");
		const renamed = renameWithContentionFallback(tempPath, targetPath);
		if (!renamed) removeTempQuietly(tempPath);
	} catch (error) {
		removeTempQuietly(tempPath);
		const reason = error instanceof Error ? error.message : String(error);
		warnCache(`failed to write .NET audit cache entry ${targetPath}: ${reason}`);
	}
};

export interface DotnetAuditOptions {
	env?: NodeJS.ProcessEnv;
	now?: () => number;
	run?: typeof runSubprocess;
}

interface CachedDotnetAuditRunner {
	cacheConfiguration: DotnetAuditCacheConfig;
	context: Pick<EngineContext, "rootDirectory" | "msbuildTiming">;
	projects: string[];
	timeout: number;
	options?: DotnetAuditOptions;
	runProject: (project: string) => Promise<AuditOutcome & { stdout?: string }>;
	isValidReport: (text: string) => boolean;
	parseReport: (output: string, rootDirectory: string) => Diagnostic[];
	skippedDiagnostic: (project: string) => Diagnostic;
}

export const runCachedDotnetAudit = async (
	runner: CachedDotnetAuditRunner,
): Promise<AuditOutcome | null> => {
	const { cacheConfiguration, context, projects, timeout, options } = runner;
	const run = options?.run ?? runSubprocess;
	const dotnetVersion = await resolveDotnetVersion(context.rootDirectory, timeout, run);
	if (!dotnetVersion) return null;

	const now = options?.now ?? Date.now;
	const probed = projects.map((project) => {
		const key = computeDotnetAuditCacheKey(context.rootDirectory, project, dotnetVersion);
		const hit = key
			? readDotnetAuditCacheEntry(
					cacheConfiguration.directory,
					key,
					cacheConfiguration.ttlMs,
					now(),
					runner.isValidReport,
				)
			: null;
		return { project, key, hit };
	});

	const misses = probed.filter((entry) => entry.hit === null);
	const liveOutcomes = new Map<string, AuditOutcome>();
	if (misses.length > 0) {
		const ran = await runEngineMsbuildPass(context, "dotnet list package", undefined, () =>
			mapWithConcurrencyLimit(misses, 4, async ({ project, key }) => {
				const raw = await runner.runProject(project);
				if (raw.completed && key && raw.stdout !== undefined) {
					writeDotnetAuditCacheEntry(cacheConfiguration.directory, key, {
						cachedAt: now(),
						rootDirectory: context.rootDirectory,
						stdout: raw.stdout,
					});
				}
				return [project, warnWhenIncomplete(raw, runner.skippedDiagnostic(project))] as const;
			}),
		);
		for (const [project, outcome] of ran) liveOutcomes.set(project, outcome);
		if (misses.some(({ project, key }) => key && liveOutcomes.get(project)?.completed)) {
			pruneExpiredDotnetAuditCacheEntries(
				cacheConfiguration.directory,
				cacheConfiguration.ttlMs,
				now(),
			);
		}
	}

	const diagnostics: Diagnostic[] = [];
	const dotnetAudit: DotnetAuditRecord[] = [];
	let completed = probed.length > 0;
	for (const { project, hit } of probed) {
		if (hit) {
			diagnostics.push(...runner.parseReport(hit.stdout, hit.rootDirectory));
			dotnetAudit.push({ project, cacheHit: true, ageMs: hit.ageMs });
			continue;
		}
		const outcome = liveOutcomes.get(project);
		if (outcome) diagnostics.push(...outcome.diagnostics);
		completed = completed && Boolean(outcome?.completed);
		dotnetAudit.push({ project, cacheHit: false });
	}
	return { diagnostics, completed, dotnetAudit };
};

export const formatDotnetAuditCacheAge = (ageMs: number): string => {
	const clamped = Math.max(0, Math.round(ageMs));
	if (clamped < 1000) return `${clamped}ms`;
	if (clamped < 60_000) return `${(clamped / 1000).toFixed(1)}s`;
	const totalMinutes = Math.floor(clamped / 60_000);
	if (totalMinutes < 60) return `${totalMinutes}m`;
	const hours = Math.floor(totalMinutes / 60);
	const minutes = totalMinutes % 60;
	return `${hours}h ${minutes}m`;
};
