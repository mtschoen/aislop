import fs from "node:fs";
import os from "node:os";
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
		const outer = makeStandaloneTempDir("aislop-standalone-env-");
		created.push(outer);
		makeDir(outer, ".git");
		const nestedTemp = makeDir(outer, "tmp");
		// os.tmpdir() reads TMPDIR on POSIX and TEMP, then TMP, on Windows.
		for (const name of ["TMPDIR", "TEMP", "TMP"]) vi.stubEnv(name, nestedTemp);
		const creations = vi.spyOn(fs, "mkdtempSync");

		expect(() => makeStandaloneTempDir("aislop-standalone-refused-")).toThrow(
			"is inside the project at",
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
		const fixture = makeStandaloneTempDir("aislop-standalone-fixture-");
		created.push(fixture);

		expect(markersAbove(fixture)).toEqual([]);
		expect(path.dirname(fixture)).toBe(standaloneTempRoot(os.tmpdir()));
	});
});
