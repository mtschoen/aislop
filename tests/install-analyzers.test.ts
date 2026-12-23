import { createHash } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import AdmZip from "adm-zip";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
// @ts-expect-error the installer is a plain ESM script without type declarations
import {
	installAnalyzers,
	isInstalled,
	packageUrl,
	readManifest,
} from "../scripts/install-analyzers.mjs";
import { removeFixtureDirectory } from "./helpers/remove-fixture-directory.js";

interface Manifest {
	flatContainer: string;
	packages: Array<{
		id: string;
		version: string;
		packageSha512: string;
		folder: string;
		assemblies: Record<string, string>;
	}>;
}

const sha256 = (bytes: Buffer): string => createHash("sha256").update(bytes).digest("hex");
const sha512 = (bytes: Buffer): string => createHash("sha512").update(bytes).digest("base64");

const buildPackage = (folder: string, assemblies: Record<string, string>): Buffer => {
	const archive = new AdmZip();
	for (const [name, content] of Object.entries(assemblies)) {
		archive.addFile(`${folder}/${name}`, Buffer.from(content));
	}
	archive.addFile("analyzers/dotnet/roslyn5.0/cs/Other.dll", Buffer.from("unpinned"));
	return archive.toBuffer();
};

const makeManifest = (
	nupkg: Buffer,
	assemblies: Record<string, string>,
	folder: string,
): Manifest => ({
	flatContainer: "https://nuget.test/v3-flatcontainer",
	packages: [
		{
			id: "Example.Analyzer",
			version: "1.2.3-Beta",
			packageSha512: sha512(nupkg),
			folder,
			assemblies: Object.fromEntries(
				Object.entries(assemblies).map(([name, content]) => [name, sha256(Buffer.from(content))]),
			),
		},
	],
});

describe("installAnalyzers", () => {
	const folder = "analyzers/dotnet/roslyn4.14/cs";
	const assemblies = {
		"Example.Analyzer.dll": "analyzer bytes",
		"Example.CodeFixers.dll": "fixer bytes",
	};
	let workspace: string;
	let directory: string;
	let nupkg: Buffer;
	let manifest: Manifest;
	let requested: string[];

	const fetchBytes = async (url: string): Promise<Buffer> => {
		requested.push(url);
		return nupkg;
	};

	beforeEach(() => {
		workspace = fs.mkdtempSync(path.join(os.tmpdir(), "aislop-install-analyzers-"));
		directory = path.join(workspace, "analyzers");
		nupkg = buildPackage(folder, assemblies);
		manifest = makeManifest(nupkg, assemblies, folder);
		requested = [];
	});

	afterEach(async () => {
		await removeFixtureDirectory(workspace);
	});

	it("builds the lowercase flat-container URL from the pinned id and version", () => {
		expect(packageUrl(manifest, manifest.packages[0])).toBe(
			"https://nuget.test/v3-flatcontainer/example.analyzer/1.2.3-beta/example.analyzer.1.2.3-beta.nupkg",
		);
	});

	it("extracts exactly the pinned assemblies from the pinned folder", async () => {
		const result = await installAnalyzers({ manifest, directory, fetchBytes });

		expect(result.status).toBe("installed");
		expect(fs.readdirSync(directory).sort()).toEqual(Object.keys(assemblies).sort());
		expect(fs.readFileSync(path.join(directory, "Example.Analyzer.dll"), "utf8")).toBe(
			"analyzer bytes",
		);
		expect(fs.readdirSync(workspace)).toEqual(["analyzers"]);
	});

	it("needs no network when the directory already holds the pinned assemblies", async () => {
		await installAnalyzers({ manifest, directory, fetchBytes });
		requested.length = 0;

		const result = await installAnalyzers({
			manifest,
			directory,
			fetchBytes: async () => {
				throw new Error("offline");
			},
		});

		expect(result.status).toBe("present");
		expect(requested).toEqual([]);
	});

	it("replaces a hand-placed or stale directory", async () => {
		fs.mkdirSync(directory);
		fs.writeFileSync(path.join(directory, "Example.Analyzer.dll"), "old version");
		fs.writeFileSync(path.join(directory, "Stray.dll"), "leftover");
		expect(isInstalled(manifest, directory)).toBe(false);

		await installAnalyzers({ manifest, directory, fetchBytes });

		expect(isInstalled(manifest, directory)).toBe(true);
		expect(fs.readdirSync(directory)).not.toContain("Stray.dll");
	});

	it("fails loudly, keeping the old directory, when offline and the files are not pinned", async () => {
		fs.mkdirSync(directory);
		fs.writeFileSync(path.join(directory, "Stray.dll"), "leftover");

		await expect(
			installAnalyzers({
				manifest,
				directory,
				fetchBytes: async () => {
					throw new Error("getaddrinfo ENOTFOUND nuget.test");
				},
			}),
		).rejects.toThrow(
			/cannot download Example\.Analyzer 1\.2\.3-Beta.*ENOTFOUND.*install-analyzers/s,
		);
		expect(fs.readdirSync(directory)).toEqual(["Stray.dll"]);
		expect(fs.readdirSync(workspace)).toEqual(["analyzers"]);
	});

	it("rejects a package whose sha512 differs from the pin", async () => {
		const tampered = buildPackage(folder, { ...assemblies, "Example.Analyzer.dll": "tampered" });

		await expect(
			installAnalyzers({ manifest, directory, fetchBytes: async () => tampered }),
		).rejects.toThrow(/SHA-512 mismatch for Example\.Analyzer 1\.2\.3-Beta/);
		expect(fs.existsSync(directory)).toBe(false);
		expect(fs.readdirSync(workspace)).toEqual([]);
	});

	it("rejects an assembly whose sha256 differs from the pin even when the package hash matches", async () => {
		const tampered = buildPackage(folder, { ...assemblies, "Example.Analyzer.dll": "tampered" });
		const repinned: Manifest = {
			...manifest,
			packages: [{ ...manifest.packages[0], packageSha512: sha512(tampered) }],
		};

		await expect(
			installAnalyzers({ manifest: repinned, directory, fetchBytes: async () => tampered }),
		).rejects.toThrow(/SHA-256 mismatch for Example\.Analyzer\.dll/);
		expect(fs.existsSync(directory)).toBe(false);
	});

	it("rejects a package that lacks a pinned assembly", async () => {
		const missingFolder: Manifest = {
			...manifest,
			packages: [{ ...manifest.packages[0], folder: "analyzers/dotnet/roslyn9.9/cs" }],
		};

		await expect(
			installAnalyzers({ manifest: missingFolder, directory, fetchBytes }),
		).rejects.toThrow(/has no analyzers\/dotnet\/roslyn9\.9\/cs\/Example\.Analyzer\.dll/);
	});
});

describe("tools/analyzer-packages.json", () => {
	const shippedManifest: Manifest = readManifest();

	it("pins every package by version, sha512 and assembly sha256", () => {
		expect(shippedManifest.packages.map((entry) => entry.id)).toEqual([
			"AsyncFixer",
			"IDisposableAnalyzers",
			"Meziantou.Analyzer",
		]);
		for (const entry of shippedManifest.packages) {
			expect(entry.version).toMatch(/^\d+\.\d+\.\d+$/);
			expect(entry.packageSha512).toMatch(/^[A-Za-z0-9+/]{86}==$/);
			expect(Object.keys(entry.assemblies).length).toBeGreaterThan(0);
			for (const hash of Object.values(entry.assemblies)) expect(hash).toMatch(/^[0-9a-f]{64}$/);
		}
	});

	it("pins the Roslyn 4.14 build that roslynator 0.12 and 0.13 can load for Meziantou", () => {
		const meziantou = shippedManifest.packages.find((entry) => entry.id === "Meziantou.Analyzer");
		expect(meziantou?.folder).toBe("analyzers/dotnet/roslyn4.14/cs");
	});

	it("downloads from the nuget.org flat container", () => {
		expect(shippedManifest.flatContainer).toBe("https://api.nuget.org/v3-flatcontainer");
	});
});
