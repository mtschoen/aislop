import childProcess from "node:child_process";
import { createHash } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { findExecutableOnPath } from "../../utils/executable-on-path.js";

// Fork-only module: the opt-in persistent `--caches-home` for jb inspectcode.
//
// Default (no environment variable): a fresh temporary directory per run,
// removed afterwards, exactly as before. With AISLOP_JB_CACHES_HOME set, the
// caches live in `<that directory>/<key>/`, where the key hashes every input
// jb's result cache ignores (see reference_jb_inspectcode_cache: the cache
// survives .editorconfig / .DotSettings edits and a tool upgrade). Any input
// change therefore starts from an empty directory. Escape hatch: delete the
// directory, or change AISLOP_JB_CACHE_EPOCH (folded into the key).

export const JB_CACHES_HOME_VARIABLE = "AISLOP_JB_CACHES_HOME";
const JB_CACHE_EPOCH_VARIABLE = "AISLOP_JB_CACHE_EPOCH";

const TEMPORARY_PREFIX = "aislop-jb-";
const SKIPPED_DIRECTORIES = new Set([".git", "node_modules", "bin", "obj"]);
const KEY_LENGTH = 24;

export interface JbCacheInputs {
	rootDirectory: string;
	target: string;
	jbIdentity: string;
	settingsContent: string;
	severityFloor: string;
	projectScope: string | undefined;
	includeCsharp: boolean;
	includeCpp: boolean;
	msbuildProperties: readonly string[];
	aislopVersion: string;
}

export interface JbCacheSession {
	/** Directory passed to `--caches-home`. */
	cachesHome: string;
	/** Directory that receives report.xml; always a private temporary directory. */
	reportDirectory: string;
	/** True when the caches directory is the shared keyed one. */
	persistent: boolean;
	/** True when the keyed directory already held a previous run's caches. */
	restored: boolean;
	/** Human-readable reason a requested persistent cache was not used, if any. */
	notice?: string;
	/** Inherit on the persistent Linux writer so it keeps the lock if the scanner dies. */
	lockFd?: number;
	/** Empty the keyed directory (degraded-model guard); a no-op when not persistent. */
	discard: () => void;
	/** Remove temporaries and release the lock. */
	close: () => void;
}

const collectConfigurationFiles = (rootDirectory: string): string[] => {
	const found: string[] = [];
	const visit = (directory: string): void => {
		const entries = fs.readdirSync(directory, { withFileTypes: true });
		for (const entry of entries) {
			const full = path.join(directory, entry.name);
			if (entry.isDirectory()) {
				if (!SKIPPED_DIRECTORIES.has(entry.name)) visit(full);
			} else if (entry.name === ".editorconfig" || entry.name.endsWith(".DotSettings")) {
				found.push(full);
			}
		}
	};
	visit(rootDirectory);
	return found.sort();
};

export const computeJbCacheKey = (
	inputs: JbCacheInputs,
	epoch: string,
	configurationFiles: string[] = collectConfigurationFiles(inputs.rootDirectory),
): string => {
	const hash = createHash("sha256");
	const add = (label: string, value: string): void => {
		hash.update(`${label}\0${value.length}\0${value}\0`);
	};
	add("epoch", epoch);
	add("aislop", inputs.aislopVersion);
	add("jb", inputs.jbIdentity);
	add("settings", inputs.settingsContent);
	add("severity", inputs.severityFloor);
	add("projects", inputs.projectScope ?? "");
	add("target", inputs.target);
	add("languages", `${inputs.includeCsharp}:${inputs.includeCpp}`);
	add("properties.count", String(inputs.msbuildProperties.length));
	for (const [index, property] of inputs.msbuildProperties.entries()) {
		add(`property:${index}`, property);
	}
	for (const file of configurationFiles) {
		const relative = path.relative(inputs.rootDirectory, file).replace(/\\/g, "/");
		add(`file:${relative}`, fs.readFileSync(file, "utf-8"));
	}
	return hash.digest("hex").slice(0, KEY_LENGTH);
};

const removeQuietly = (target: string, recursive = true): void => {
	try {
		fs.rmSync(target, { recursive, force: true });
	} catch (cleanupError) {
		console.error(
			`aislop: warning: failed to clean up ${recursive ? "cache directory" : "cache lock"} ${target}: ${cleanupError instanceof Error ? cleanupError.message : String(cleanupError)}`,
		);
	}
};

// Exclusive-create lock file holding the owner's pid, kept beside (not inside)
// the keyed directory so wiping the caches never removes it. Any existing lock
// is treated as contention rather than unlinked automatically, so a concurrent
// initializer between file creation and pid write can never be evicted.
const acquireExclusiveFile = (lockPath: string): number | undefined => {
	try {
		return fs.openSync(lockPath, "wx");
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code === "EEXIST") return undefined;
		throw error;
	}
};

const FLOCK_CONTENTION = 75;

const acquireLinuxLock = (lockPath: string): number | undefined => {
	const flock = findExecutableOnPath("flock");
	if (!flock) throw new Error("flock executable not found on PATH");
	const fd = fs.openSync(lockPath, "a");
	let acquired = false;
	try {
		const result = childProcess.spawnSync(flock, ["-n", "-E", String(FLOCK_CONTENTION), "3"], {
			stdio: ["ignore", "ignore", "pipe", fd],
			encoding: "utf8",
		});
		if (result.error) throw result.error;
		if (result.status === FLOCK_CONTENTION) return undefined;
		if (result.status !== 0) {
			throw new Error(`flock failed (${result.signal ?? result.status}): ${result.stderr.trim()}`);
		}
		acquired = true;
		return fd;
	} finally {
		if (!acquired) fs.closeSync(fd);
	}
};

const openTemporarySession = (notice?: string): JbCacheSession => {
	const directory = fs.mkdtempSync(path.join(os.tmpdir(), TEMPORARY_PREFIX));
	return {
		cachesHome: directory,
		reportDirectory: directory,
		persistent: false,
		restored: false,
		notice,
		discard: () => {},
		close: () => removeQuietly(directory),
	};
};

/** Open the caches for one jb invocation. `environment` is injectable for tests. */
export const openJbCacheSession = (
	inputs: JbCacheInputs | null,
	environment: NodeJS.ProcessEnv = process.env,
): JbCacheSession => {
	const configured = environment[JB_CACHES_HOME_VARIABLE]?.trim();
	if (!configured) return openTemporarySession();
	if (!inputs) {
		return openTemporarySession(
			`${JB_CACHES_HOME_VARIABLE} ignored: the jb version could not be determined`,
		);
	}
	let key: string;
	try {
		key = computeJbCacheKey(inputs, environment[JB_CACHE_EPOCH_VARIABLE] ?? "");
	} catch (error) {
		return openTemporarySession(
			`${JB_CACHES_HOME_VARIABLE} ignored: could not compute the persistent jb cache key (${error})`,
		);
	}
	const cachesRoot = path.resolve(configured);
	const keyedDirectory = path.join(cachesRoot, key);
	const lockPath = path.join(cachesRoot, `${key}.lock`);
	const linux = process.platform === "linux";
	let lock: number | undefined;
	let restored = false;
	let reportDirectory: string | undefined;
	const releaseLock = () => {
		if (lock === undefined) return;
		const fd = lock;
		lock = undefined;
		// Close our copy, not the shared open file description's lock.
		if (linux) fs.closeSync(fd);
		else removeQuietly(lockPath, false);
	};
	try {
		fs.mkdirSync(cachesRoot, { recursive: true });
		lock = linux ? acquireLinuxLock(lockPath) : acquireExclusiveFile(lockPath);
		if (lock !== undefined) {
			if (!linux) {
				try {
					fs.writeFileSync(lock, String(process.pid));
				} finally {
					fs.closeSync(lock);
				}
			}
			restored = fs.existsSync(keyedDirectory) && fs.readdirSync(keyedDirectory).length > 0;
			fs.mkdirSync(keyedDirectory, { recursive: true });
			reportDirectory = fs.mkdtempSync(path.join(os.tmpdir(), TEMPORARY_PREFIX));
		}
	} catch (error) {
		releaseLock();
		return openTemporarySession(
			`persistent jb caches ${keyedDirectory} could not be opened (${error instanceof Error ? error.message : String(error)}); scanning with private caches`,
		);
	}
	if (reportDirectory === undefined) {
		return openTemporarySession(
			linux
				? `persistent jb caches ${key} are locked (in use by another aislop run or its InspectCode process); scanning with private caches`
				: `persistent jb caches ${key} are locked (in use by another aislop run, or left behind by a crashed run); scanning with private caches (delete ${lockPath} when idle or change ${JB_CACHE_EPOCH_VARIABLE} to reset)`,
		);
	}
	let fallbackDirectory: string | null = null;
	const session: JbCacheSession = {
		cachesHome: keyedDirectory,
		reportDirectory,
		persistent: true,
		restored,
		lockFd: linux ? lock : undefined,
		discard: () => {
			try {
				fs.rmSync(keyedDirectory, { recursive: true, force: true });
				fs.mkdirSync(keyedDirectory, { recursive: true });
				session.restored = false;
			} catch (error) {
				const reason = error instanceof Error ? error.message : String(error);
				fallbackDirectory = fs.mkdtempSync(path.join(os.tmpdir(), TEMPORARY_PREFIX));
				session.cachesHome = fallbackDirectory;
				session.persistent = false;
				session.restored = false;
				console.error(
					`aislop: warning: failed to wipe persistent jb caches ${keyedDirectory} (${reason}); rerunning in private caches instead`,
				);
			}
		},
		close: () => {
			removeQuietly(reportDirectory);
			if (fallbackDirectory) removeQuietly(fallbackDirectory);
			releaseLock();
		},
	};
	return session;
};

const findJbLauncher = (command: string): string | null => {
	if (path.isAbsolute(command)) return command;
	const extensions = process.platform === "win32" ? ["", ".exe", ".cmd", ".bat"] : [""];
	for (const directory of (process.env.PATH ?? "").split(path.delimiter)) {
		if (!directory) continue;
		for (const extension of extensions) {
			const candidate = path.join(directory, command + extension);
			try {
				if (fs.statSync(candidate).isFile()) return candidate;
			} catch {
				// Not here; keep looking.
			}
		}
	}
	return null;
};

/** The jb tool version as far as the command line shows it: the banner line of
 *  `jb inspectcode --help` plus the launcher's size and modification time (a tool
 *  reinstall or upgrade changes them even when the banner stays at `2026.2`).
 *  Null when the banner cannot be read, which disables the persistent cache. */
export const resolveJbIdentity = async (
	jb: string,
	rootDirectory: string,
	run: (
		command: string,
		args: string[],
		options: { cwd: string; timeout: number },
	) => Promise<{ stdout: string }>,
): Promise<string | null> => {
	try {
		const result = await run(jb, ["inspectcode", "--help"], {
			cwd: rootDirectory,
			timeout: 60_000,
		});
		const banner = result.stdout.split(/\r?\n/).find((line) => line.trim().length > 0);
		if (!banner) return null;
		const launcher = findJbLauncher(jb);
		const stats = launcher ? fs.statSync(launcher) : null;
		return `${banner.trim()}|${stats ? `${stats.size}:${stats.mtimeMs}` : "unknown"}`;
	} catch {
		return null;
	}
};
