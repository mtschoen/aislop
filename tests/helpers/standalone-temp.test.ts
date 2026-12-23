import fs from "node:fs";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { removeFixtureDirectory } from "./remove-fixture-directory.js";
import { makeStandaloneTempDir, standaloneTempRoot } from "./standalone-temp.js";

const created: string[] = [];

const makeDir = (parent: string, ...segments: string[]): string => {
	const directory = path.join(parent, ...segments);
	fs.mkdirSync(directory, { recursive: true });
	return directory;
};

afterEach(async () => {
	vi.restoreAllMocks();
	vi.unstubAllEnvs();
	for (const directory of created.splice(0)) await removeFixtureDirectory(directory);
});

// Call this after building a test's scaffolding, which may itself need an ambient explicit root.
// os.tmpdir() reads TMPDIR on POSIX and TEMP, then TMP, on Windows.
const configure = (tempDirectory: string, explicitRoot?: string): void => {
	for (const name of ["TMPDIR", "TEMP", "TMP"]) vi.stubEnv(name, tempDirectory);
	vi.stubEnv("AISLOP_TEST_STANDALONE_ROOT", explicitRoot);
};

const makeNestedTemp = (prefix: string): { outer: string; nestedTemp: string } => {
	const outer = makeStandaloneTempDir(prefix);
	created.push(outer);
	makeDir(outer, ".git");
	return { outer, nestedTemp: makeDir(outer, "tmp") };
};

const markersAbove = (directory: string): string[] => {
	const found: string[] = [];
	let current = path.resolve(directory);
	while (true) {
		for (const marker of [".git", path.join(".aislop", "config.yml")]) {
			if (fs.existsSync(path.join(current, marker))) found.push(path.join(current, marker));
		}
		const parent = path.dirname(current);
		if (parent === current) return found;
		current = parent;
	}
};

describe("standaloneTempRoot", () => {
	it("returns the temp directory itself when no project encloses it", () => {
		const outside = makeStandaloneTempDir("aislop-standalone-outside-");
		created.push(outside);

		expect(standaloneTempRoot(outside)).toBe(outside);
	});

	it.each([
		["a .git directory", ".git"],
		["an aislop config", path.join(".aislop", "config.yml")],
	])("refuses a nested temp directory below %s", (_label, marker) => {
		const outer = makeStandaloneTempDir("aislop-standalone-outer-");
		created.push(outer);
		makeDir(outer, path.dirname(marker));
		if (marker === ".git") makeDir(outer, marker);
		else fs.writeFileSync(path.join(outer, marker), "version: 1\n");
		const nestedTemp = makeDir(outer, "tmp", "nested");
		const creations = vi.spyOn(fs, "mkdtempSync");

		expect(() => standaloneTempRoot(nestedTemp)).toThrow(
			`temp directory ${nestedTemp} is inside the project at ${outer}`,
		);
		expect(creations).not.toHaveBeenCalled();
	});

	it("refuses a temp directory that is itself a project root", () => {
		const project = makeStandaloneTempDir("aislop-standalone-root-");
		created.push(project);
		// A linked worktree has a ".git" file rather than a directory.
		fs.writeFileSync(path.join(project, ".git"), "gitdir: elsewhere\n");

		expect(() => standaloneTempRoot(project)).toThrow(`is inside the project at ${project}`);
	});

	it("refuses the configured temp directory without creating anything", () => {
		const { outer, nestedTemp } = makeNestedTemp("aislop-standalone-env-");
		configure(nestedTemp);
		const creations = vi.spyOn(fs, "mkdtempSync");

		expect(() => makeStandaloneTempDir("aislop-standalone-refused-")).toThrow(
			`temp directory ${nestedTemp} is inside the project at ${outer}; ` +
				"set AISLOP_TEST_STANDALONE_ROOT to a directory outside every Git checkout and aislop project, " +
				"or point TMPDIR (TEMP on Windows) at one",
		);
		expect(creations).not.toHaveBeenCalled();
	});

	it("names a temp directory that does not exist", () => {
		const outside = makeStandaloneTempDir("aislop-standalone-missing-");
		created.push(outside);
		const missing = path.join(outside, "absent");

		expect(() => standaloneTempRoot(missing)).toThrow(`temp directory ${missing} is not usable`);
		expect(fs.existsSync(missing)).toBe(false);
	});

	it("resolves a linked temp directory before checking ancestors (#214)", () => {
		const outer = makeStandaloneTempDir("aislop-standalone-outer-");
		const linkParent = makeStandaloneTempDir("aislop-standalone-link-");
		created.push(outer, linkParent);
		makeDir(outer, ".git");
		const nestedTemp = makeDir(outer, "tmp", "nested");
		const linkedTemp = path.join(linkParent, "temp-link");
		// A junction needs no privilege on Windows; the type is ignored elsewhere.
		fs.symlinkSync(nestedTemp, linkedTemp, "junction");

		expect(() => standaloneTempRoot(linkedTemp)).toThrow(`is inside the project at ${outer}`);
	});

	it("ignores an aislop state directory without a config file", () => {
		const outer = makeStandaloneTempDir("aislop-standalone-state-");
		created.push(outer);
		makeDir(outer, ".aislop", "hook-state");
		const nestedTemp = makeDir(outer, "scratch");

		expect(standaloneTempRoot(nestedTemp)).toBe(nestedTemp);
	});

	it("makes fixture directories no project encloses", () => {
		const temp = makeStandaloneTempDir("aislop-standalone-temp-");
		created.push(temp);
		configure(temp);

		const fixture = makeStandaloneTempDir("aislop-standalone-fixture-");

		expect(markersAbove(fixture)).toEqual([]);
		expect(path.dirname(fixture)).toBe(temp);
	});
});

describe("AISLOP_TEST_STANDALONE_ROOT", () => {
	it("holds the fixtures when the temp directory is inside a project", () => {
		const { nestedTemp } = makeNestedTemp("aislop-standalone-explicit-");
		const explicitRoot = makeStandaloneTempDir("aislop-standalone-chosen-");
		created.push(explicitRoot);
		configure(nestedTemp, explicitRoot);

		const fixture = makeStandaloneTempDir("aislop-standalone-fixture-");

		expect(path.dirname(fixture)).toBe(explicitRoot);
		expect(fs.readdirSync(nestedTemp)).toEqual([]);
	});

	it("is created when it does not exist yet", () => {
		const parent = makeStandaloneTempDir("aislop-standalone-parent-");
		created.push(parent);
		const explicitRoot = path.join(parent, "absent", "root");
		configure(parent, explicitRoot);

		const fixture = makeStandaloneTempDir("aislop-standalone-fixture-");

		expect(path.dirname(fixture)).toBe(explicitRoot);
	});

	it("is ignored when empty", () => {
		const temp = makeStandaloneTempDir("aislop-standalone-empty-");
		created.push(temp);
		configure(temp, "");

		expect(path.dirname(makeStandaloneTempDir("aislop-standalone-fixture-"))).toBe(temp);
	});

	it.each([
		["itself inside a project", "scratch"],
		["missing below a project", path.join("absent", "root")],
	])("is refused when %s, without creating anything", (_label, relative) => {
		const { outer } = makeNestedTemp("aislop-standalone-enclosed-");
		makeDir(outer, "scratch");
		const explicitRoot = path.join(outer, relative);
		const temp = makeStandaloneTempDir("aislop-standalone-temp-");
		created.push(temp);
		configure(temp, explicitRoot);
		const creations = [vi.spyOn(fs, "mkdirSync"), vi.spyOn(fs, "mkdtempSync")];

		expect(() => makeStandaloneTempDir("aislop-standalone-refused-")).toThrow(
			`AISLOP_TEST_STANDALONE_ROOT directory ${explicitRoot} is inside the project at ${outer}; ` +
				"set it to a directory outside every Git checkout and aislop project",
		);
		for (const creation of creations) expect(creation).not.toHaveBeenCalled();
	});

	it("is checked after resolving links", () => {
		const { outer, nestedTemp } = makeNestedTemp("aislop-standalone-linked-");
		const linkParent = makeStandaloneTempDir("aislop-standalone-link-");
		created.push(linkParent);
		const linkedRoot = path.join(linkParent, "root-link");
		fs.symlinkSync(nestedTemp, linkedRoot, "junction");
		configure(linkParent, linkedRoot);

		expect(() => makeStandaloneTempDir("aislop-standalone-refused-")).toThrow(
			`is inside the project at ${outer}`,
		);
	});

	it("names a root that cannot be created", () => {
		const temp = makeStandaloneTempDir("aislop-standalone-blocked-");
		created.push(temp);
		const file = path.join(temp, "file");
		fs.writeFileSync(file, "");
		const explicitRoot = path.join(file, "root");
		configure(temp, explicitRoot);

		expect(() => makeStandaloneTempDir("aislop-standalone-refused-")).toThrow(
			`AISLOP_TEST_STANDALONE_ROOT directory ${explicitRoot} is not usable`,
		);
	});
});
