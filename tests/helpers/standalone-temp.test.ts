import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { removeFixtureDirectory } from "./remove-fixture-directory.js";
import { makeStandaloneTempDir, standaloneTempRoot } from "./standalone-temp.js";

const created: string[] = [];

const makeDir = (parent: string, ...segments: string[]): string => {
	const directory = path.join(parent, ...segments);
	fs.mkdirSync(directory, { recursive: true });
	return directory;
};

afterEach(async () => {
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

	it("moves out of a checkout that encloses a nested temp directory", () => {
		const outer = makeStandaloneTempDir("aislop-standalone-outer-");
		created.push(outer);
		makeDir(outer, ".git");
		const nestedTemp = makeDir(outer, "tmp", "nested");

		const root = standaloneTempRoot(nestedTemp);

		expect(root).not.toBe(nestedTemp);
		expect(path.relative(outer, root).startsWith("..")).toBe(true);
		expect(markersAbove(root)).toEqual([]);
	});

	it("resolves a symlinked temp directory before checking ancestors (#214)", () => {
		const outer = makeStandaloneTempDir("aislop-standalone-outer-");
		const linkParent = makeStandaloneTempDir("aislop-standalone-link-");
		created.push(outer, linkParent);
		makeDir(outer, ".git");
		const nestedTemp = makeDir(outer, "tmp", "nested");
		const linkedTemp = path.join(linkParent, "temp-link");
		try {
			fs.symlinkSync(nestedTemp, linkedTemp, "dir");
		} catch (error) {
			if ((error as NodeJS.ErrnoException).code === "EPERM") return;
			throw error;
		}

		const root = standaloneTempRoot(linkedTemp);

		expect(root).not.toBe(linkedTemp);
		expect(path.relative(outer, root).startsWith("..")).toBe(true);
		expect(markersAbove(root)).toEqual([]);
	});

	it("treats an enclosing aislop config directory as a project too", () => {
		const outer = makeStandaloneTempDir("aislop-standalone-config-");
		created.push(outer);
		makeDir(outer, ".aislop");
		fs.writeFileSync(path.join(outer, ".aislop", "config.yml"), "version: 1\n");
		const nestedTemp = makeDir(outer, "scratch");

		expect(markersAbove(standaloneTempRoot(nestedTemp))).toEqual([]);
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
