#!/usr/bin/env node

import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const SEMVER_PATTERN =
	/^v?(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)(?:-([0-9A-Za-z.-]+))?(?:\+([0-9A-Za-z.-]+))?$/;

/**
 * Keep these bounded intervals aligned with package.json engines.node
 * (`^22.18.0 || >=24.11.0`) and its manifest drift test.
 */
export function isSupportedNodeVersion(versionText) {
	if (typeof versionText !== "string") {
		return false;
	}
	const trimmed = versionText.trim();
	const match = SEMVER_PATTERN.exec(trimmed);
	if (!match) {
		return false;
	}
	const major = Number(match[1]);
	const minor = Number(match[2]);
	const prerelease = match[4];
	if (prerelease) {
		return false;
	}
	return (major === 22 && minor >= 18) || (major === 24 && minor >= 11) || major > 24;
}

export function verifyNodeVersion(versionText, requiredRange) {
	const trimmed = typeof versionText === "string" ? versionText.trim() : "";
	if (isSupportedNodeVersion(trimmed)) {
		return { supported: true, version: trimmed };
	}
	return {
		supported: false,
		version: trimmed,
		message: `Host Node ${trimmed || "<empty>"} does not satisfy package.json engines.node '${requiredRange}'; the preinstalled runner Node needs upgrading.`,
	};
}

const isEntrypoint =
	typeof process.argv[1] === "string" &&
	path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);

if (isEntrypoint) {
	const manifestPath = path.resolve(process.cwd(), "package.json");
	const manifest = JSON.parse(fs.readFileSync(manifestPath, "utf8"));
	const requiredRange = manifest?.engines?.node ?? "";
	const detectedVersion = process.argv[2] ?? process.version;
	const result = verifyNodeVersion(detectedVersion, requiredRange);
	if (!result.supported) {
		process.stderr.write(`${result.message}\n`);
		process.exit(1);
	}
	process.stdout.write(`${result.version}\n`);
}
