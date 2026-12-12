#!/usr/bin/env node

// Installs the pinned C# analyzer assemblies (AsyncFixer, IDisposableAnalyzers,
// Meziantou.Analyzer) into tools/analyzers/, the directory every `roslynator analyze`
// run loads through --analyzer-assemblies. tools/analyzer-packages.json is the single
// source of versions and hashes. Each package is verified against its pinned NuGet
// sha512 and each assembly against its pinned sha256. New files are staged and
// verified before replacement; the replacement itself is not atomic.
//
// Run from the `prepare` script (pnpm install) and from `aislop-tools`. Idempotent: a
// directory that already holds exactly the pinned assemblies is left alone and needs no
// network. Any other state without network access is an error, never a silent skip.

import { createHash } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import AdmZip from "adm-zip";

const THIS_FILE = fileURLToPath(import.meta.url);
const PACKAGE_ROOT = path.resolve(path.dirname(THIS_FILE), "..");
const DEFAULT_MANIFEST_PATH = path.join(PACKAGE_ROOT, "tools", "analyzer-packages.json");
const DEFAULT_DIRECTORY = path.join(PACKAGE_ROOT, "tools", "analyzers");
const USER_AGENT = "aislop-installer";
const DOWNLOAD_ATTEMPTS = 3;
const RETRYABLE_HTTP_STATUSES = new Set([408, 425, 429, 500, 502, 503, 504]);

const sleep = (milliseconds) => new Promise((resolve) => setTimeout(resolve, milliseconds));

const digestOf = (bytes, algorithm, encoding) =>
	createHash(algorithm).update(bytes).digest(encoding);

export const readManifest = (manifestPath = DEFAULT_MANIFEST_PATH) =>
	JSON.parse(fs.readFileSync(manifestPath, "utf8"));

export const packageUrl = (manifest, { id, version }) => {
	const idLower = id.toLowerCase();
	const versionLower = version.toLowerCase();
	return `${manifest.flatContainer}/${idLower}/${versionLower}/${idLower}.${versionLower}.nupkg`;
};

export const fetchWithRetries = async (url) => {
	let lastError = null;
	for (let attempt = 1; attempt <= DOWNLOAD_ATTEMPTS; attempt += 1) {
		try {
			const response = await fetch(url, { headers: { "User-Agent": USER_AGENT } });
			if (response.ok) return Buffer.from(await response.arrayBuffer());
			lastError = new Error(`HTTP ${response.status} from ${url}`);
			if (!RETRYABLE_HTTP_STATUSES.has(response.status)) break;
		} catch (error) {
			lastError = new Error(
				`${url}: ${error instanceof Error ? (error.cause?.message ?? error.message) : String(error)}`,
			);
		}
		if (attempt < DOWNLOAD_ATTEMPTS) await sleep(400 * attempt);
	}
	throw lastError;
};

const expectedAssemblies = (manifest) =>
	manifest.packages.flatMap((entry) => Object.entries(entry.assemblies));

// True only when the directory holds exactly the pinned assemblies: an extra DLL would
// be passed to roslynator too, so a hand-placed leftover counts as drift.
export const isInstalled = (manifest, directory) => {
	let present;
	try {
		present = fs.readdirSync(directory).filter((name) => name.toLowerCase().endsWith(".dll"));
	} catch {
		return false;
	}
	const expected = new Map(expectedAssemblies(manifest));
	if (present.length !== expected.size) return false;
	return present.every(
		(name) =>
			expected.has(name) &&
			digestOf(fs.readFileSync(path.join(directory, name)), "sha256", "hex") ===
				expected.get(name),
	);
};

const extractAssemblies = (entry, nupkgBytes) => {
	const actualPackageHash = digestOf(nupkgBytes, "sha512", "base64");
	if (actualPackageHash !== entry.packageSha512) {
		throw new Error(
			`SHA-512 mismatch for ${entry.id} ${entry.version}: expected ${entry.packageSha512}, got ${actualPackageHash}`,
		);
	}
	const archive = new AdmZip(nupkgBytes);
	const extracted = [];
	for (const [name, expectedSha256] of Object.entries(entry.assemblies)) {
		const archiveEntry = archive.getEntry(`${entry.folder}/${name}`);
		if (!archiveEntry) {
			throw new Error(`${entry.id} ${entry.version} has no ${entry.folder}/${name}`);
		}
		const bytes = archiveEntry.getData();
		const actualSha256 = digestOf(bytes, "sha256", "hex");
		if (actualSha256 !== expectedSha256) {
			throw new Error(
				`SHA-256 mismatch for ${name} from ${entry.id} ${entry.version}: expected ${expectedSha256}, got ${actualSha256}`,
			);
		}
		extracted.push({ name, bytes });
	}
	return extracted;
};

/**
 * Makes `directory` hold exactly the manifest's analyzer assemblies.
 * `fetchBytes(url)` resolves to a Buffer; tests inject it, the CLI uses the network.
 */
export const installAnalyzers = async ({
	manifest = readManifest(),
	directory = DEFAULT_DIRECTORY,
	fetchBytes = fetchWithRetries,
	log = () => {},
} = {}) => {
	if (isInstalled(manifest, directory)) {
		log(`C# analyzers already present in ${directory}`);
		return { status: "present" };
	}
	const staging = `${directory}.staging-${process.pid}`;
	fs.rmSync(staging, { recursive: true, force: true });
	fs.mkdirSync(staging, { recursive: true });
	try {
		for (const entry of manifest.packages) {
			let nupkgBytes;
			try {
				nupkgBytes = await fetchBytes(packageUrl(manifest, entry));
			} catch (error) {
				throw new Error(
					`cannot download ${entry.id} ${entry.version} (${error instanceof Error ? error.message : String(error)}); ` +
						`${directory} is missing or differs from tools/analyzer-packages.json. ` +
						"Connect to nuget.org and run: node scripts/install-analyzers.mjs",
				);
			}
			for (const { name, bytes } of extractAssemblies(entry, nupkgBytes)) {
				fs.writeFileSync(path.join(staging, name), bytes);
			}
			log(`Fetched ${entry.id} ${entry.version}`);
		}
		fs.rmSync(directory, { recursive: true, force: true });
		fs.renameSync(staging, directory);
	} catch (error) {
		fs.rmSync(staging, { recursive: true, force: true });
		throw error;
	}
	log(`Installed ${expectedAssemblies(manifest).length} C# analyzer assemblies into ${directory}`);
	return { status: "installed" };
};

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
	installAnalyzers({ log: (message) => console.error(`[aislop] ${message}`) }).catch((error) => {
		console.error(
			`[aislop] analyzer installation failed: ${error instanceof Error ? error.message : String(error)}`,
		);
		process.exitCode = 1;
	});
}
