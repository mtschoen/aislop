import fs from "node:fs";
import path from "node:path";
import { isRecord } from "./audit-value.js";

// Fork-only module: removes expired .NET audit cache entries so a shared cache
// folder does not grow without limit.

const CACHE_ENTRY_NAME = /^[0-9a-f]{64}\.json$/;

const removeIfExpired = (entryPath: string, ttlMs: number, nowMs: number): void => {
	try {
		const parsed: unknown = JSON.parse(fs.readFileSync(entryPath, "utf8"));
		if (!isRecord(parsed) || typeof parsed.cachedAt !== "number") return;
		if (nowMs - parsed.cachedAt >= ttlMs) fs.rmSync(entryPath, { force: true });
	} catch {
		// Unreadable, held or already removed by another job: a later write retries.
	}
};

export const pruneExpiredDotnetAuditCacheEntries = (
	directory: string,
	ttlMs: number,
	nowMs: number,
): void => {
	let entries: fs.Dirent[];
	try {
		entries = fs.readdirSync(directory, { withFileTypes: true });
	} catch {
		return;
	}
	for (const entry of entries) {
		if (entry.isFile() && CACHE_ENTRY_NAME.test(entry.name)) {
			removeIfExpired(path.join(directory, entry.name), ttlMs, nowMs);
		}
	}
};
