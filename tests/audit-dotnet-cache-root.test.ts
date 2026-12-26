import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { inspectDotnetAudit } from "../src/engines/security/audit-dotnet.js";
import { computeDotnetAuditCacheKey } from "../src/engines/security/audit-dotnet-cache.js";
import { removeFixtureDirectory } from "./helpers/remove-fixture-directory.js";

const HOUR_MS = 60 * 60 * 1000;
const BASE_TIME = Date.UTC(2026, 11, 14, 12, 0, 0);
const PROJECT = "src/App/App.csproj";

const createdDirectories: string[] = [];

const makeTemporaryDirectory = (prefix: string): string => {
	const directory = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
	createdDirectories.push(directory);
	return directory;
};

afterEach(async () => {
	vi.restoreAllMocks();
	for (const directory of createdDirectories.splice(0)) {
		await removeFixtureDirectory(directory);
	}
});

// The path fields NuGet writes into project.assets.json.
const assetsFor = (
	rootDirectory: string,
	packageVersion = "12.0.1",
	packagesPath = path.join(os.tmpdir(), "nuget-packages"),
): string => {
	const projectPath = path.join(rootDirectory, "src", "App", "App.csproj");
	return JSON.stringify({
		version: 3,
		libraries: { [`Newtonsoft.Json/${packageVersion}`]: { type: "package" } },
		packageFolders: { [packagesPath]: {} },
		project: {
			restore: {
				projectUniqueName: projectPath,
				projectPath,
				packagesPath,
				outputPath: `${path.join(rootDirectory, "src", "App", "obj")}${path.sep}`,
				configFilePaths: [path.join(rootDirectory, "NuGet.Config")],
			},
		},
	});
};

const writeProject = (rootDirectory: string, assets: string): void => {
	const assetsDirectory = path.join(rootDirectory, "src", "App", "obj");
	fs.mkdirSync(assetsDirectory, { recursive: true });
	fs.writeFileSync(path.join(rootDirectory, PROJECT), "<Project />\n");
	fs.writeFileSync(path.join(assetsDirectory, "project.assets.json"), assets);
};

const keyFor = (rootDirectory: string): string | null =>
	computeDotnetAuditCacheKey(rootDirectory, PROJECT, "10.0.114");

const vulnerableReport = (rootDirectory: string): string =>
	JSON.stringify({
		version: 1,
		projects: [
			{
				path: path.join(rootDirectory, PROJECT),
				frameworks: [
					{
						framework: "net10.0",
						topLevelPackages: [
							{
								id: "Newtonsoft.Json",
								resolvedVersion: "12.0.1",
								vulnerabilities: [
									{
										severity: "High",
										advisoryurl: "https://github.com/advisories/GHSA-5crp-9r3c-p9vr",
									},
								],
							},
						],
					},
				],
			},
		],
	});

const audit = (
	rootDirectory: string,
	cacheDirectory: string,
	nowMs: number,
	listReport: () => string,
) =>
	inspectDotnetAudit({ rootDirectory, dependencyAuditFiles: [PROJECT] }, 5000, {
		env: { AISLOP_AUDIT_CACHE_HOME: cacheDirectory },
		now: () => nowMs,
		run: async (_command: string, args: string[]) => ({
			stdout: args[0] === "--version" ? "10.0.114\n" : listReport(),
			stderr: "",
			exitCode: 0,
		}),
	});

describe("audit-dotnet-cache key across checkouts", () => {
	it("gives one key to the same project under two roots", () => {
		const rootA = makeTemporaryDirectory("aislop-audit-rootA-");
		const rootB = makeTemporaryDirectory("aislop-audit-rootB-");
		writeProject(rootA, assetsFor(rootA));
		writeProject(rootB, assetsFor(rootB));

		expect(keyFor(rootA)).toBeTruthy();
		expect(keyFor(rootB)).toBe(keyFor(rootA));
	});

	it("still misses on a changed dependency or a different package folder", () => {
		const rootA = makeTemporaryDirectory("aislop-audit-rootA-");
		const rootB = makeTemporaryDirectory("aislop-audit-rootB-");
		const rootC = makeTemporaryDirectory("aislop-audit-rootC-");
		writeProject(rootA, assetsFor(rootA));
		writeProject(rootB, assetsFor(rootB, "13.0.3"));
		writeProject(rootC, assetsFor(rootC, "12.0.1", path.join(os.tmpdir(), "other-packages")));

		expect(keyFor(rootB)).not.toBe(keyFor(rootA));
		expect(keyFor(rootC)).not.toBe(keyFor(rootA));
	});

	it("gives one key when the scan root is a link to the folder NuGet recorded", () => {
		const real = fs.realpathSync.native(makeTemporaryDirectory("aislop-audit-real-"));
		const other = makeTemporaryDirectory("aislop-audit-other-");
		const link = path.join(makeTemporaryDirectory("aislop-audit-links-"), "checkout");
		writeProject(real, assetsFor(real));
		writeProject(other, assetsFor(other));
		fs.symlinkSync(real, link, "junction");

		expect(keyFor(link)).toBe(keyFor(other));
	});

	it("serves a report written under one root to another, with paths resolved there", async () => {
		const rootA = makeTemporaryDirectory("aislop-audit-rootA-");
		const rootB = makeTemporaryDirectory("aislop-audit-rootB-");
		const cacheDirectory = makeTemporaryDirectory("aislop-audit-cache-");
		writeProject(rootA, assetsFor(rootA));
		writeProject(rootB, assetsFor(rootB));

		const first = await audit(rootA, cacheDirectory, BASE_TIME, () => vulnerableReport(rootA));
		await removeFixtureDirectory(rootA);
		const second = await audit(rootB, cacheDirectory, BASE_TIME + 1000, () => {
			throw new Error("rootB must not run live");
		});

		expect(second.dotnetAudit).toEqual([{ project: PROJECT, cacheHit: true, ageMs: 1000 }]);
		expect(second.diagnostics).toEqual(first.diagnostics);
		expect(second.diagnostics[0]?.filePath).toBe(PROJECT);
	});
});

describe("replaceScanRoot", () => {
	const load = async () =>
		(await import("../src/engines/security/audit-dotnet-cache-root.js")).replaceScanRoot;
	const root = "C:\\work\\One";

	it("replaces a Windows root in escaped, forward-slash and other-case spellings", async () => {
		const replaceScanRoot = await load();
		const spellings = [
			"C:\\work\\One\\App.csproj",
			"c:\\WORK\\one\\App.csproj",
			"C:/work/One/App.csproj",
		];
		const text = JSON.stringify([...spellings, root]);

		expect(JSON.parse(replaceScanRoot(text, [root]))).toEqual([
			"<scan-root>\\App.csproj",
			"<scan-root>\\App.csproj",
			"<scan-root>/App.csproj",
			"<scan-root>",
		]);
	});

	it("leaves a sibling folder that only shares the prefix", async () => {
		const replaceScanRoot = await load();
		const text = JSON.stringify(["C:\\work\\OneMore\\App.csproj", "/srv/application"]);

		expect(replaceScanRoot(text, [root, "/srv/app"])).toBe(text);
	});

	it("matches a POSIX root case-sensitively and ignores a filesystem root", async () => {
		const replaceScanRoot = await load();
		const text = JSON.stringify(["/srv/App/a", "/srv/app/a"]);

		expect(JSON.parse(replaceScanRoot(text, ["/srv/app/"]))).toEqual([
			"/srv/App/a",
			"<scan-root>/a",
		]);
		expect(replaceScanRoot(text, ["/", "C:\\"])).toBe(text);
	});
});

describe("audit-dotnet-cache expiry", () => {
	const writeEntry = (directory: string, name: string, cachedAt: number): string => {
		const filePath = path.join(directory, name);
		fs.writeFileSync(filePath, JSON.stringify({ schemaVersion: "1", cachedAt }));
		return filePath;
	};

	const setUp = () => {
		const root = makeTemporaryDirectory("aislop-audit-prune-");
		const cacheDirectory = makeTemporaryDirectory("aislop-audit-cache-");
		writeProject(root, assetsFor(root));
		return { root, cacheDirectory };
	};

	it("removes expired entries when writing and keeps everything else", async () => {
		const { root, cacheDirectory } = setUp();
		const expired = writeEntry(cacheDirectory, `${"a".repeat(64)}.json`, BASE_TIME - 24 * HOUR_MS);
		const fresh = writeEntry(cacheDirectory, `${"b".repeat(64)}.json`, BASE_TIME - 23 * HOUR_MS);
		const foreign = writeEntry(cacheDirectory, "settings.json", BASE_TIME - 48 * HOUR_MS);
		const corrupt = path.join(cacheDirectory, `${"c".repeat(64)}.json`);
		fs.writeFileSync(corrupt, "{not json");

		await audit(root, cacheDirectory, BASE_TIME, () => vulnerableReport(root));

		expect(fs.existsSync(expired)).toBe(false);
		expect([fresh, foreign, corrupt].map((filePath) => fs.existsSync(filePath))).toEqual([
			true,
			true,
			true,
		]);
		expect(fs.readdirSync(cacheDirectory)).toHaveLength(4);
	});

	it("completes the audit when another process holds or already removed an entry", async () => {
		const { root, cacheDirectory } = setUp();
		writeEntry(cacheDirectory, `${"a".repeat(64)}.json`, BASE_TIME - 24 * HOUR_MS);
		const remove = vi.spyOn(fs, "rmSync").mockImplementation(() => {
			throw Object.assign(new Error("held"), { code: "EPERM" });
		});

		const result = await audit(root, cacheDirectory, BASE_TIME, () => vulnerableReport(root));

		expect(remove).toHaveBeenCalledTimes(1);
		expect(result.completed).toBe(true);
		remove.mockRestore();
	});
});
