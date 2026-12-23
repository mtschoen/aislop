import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
	filterEnumeratedProjectFiles,
	filterProjectDeclarationFiles,
} from "../src/utils/source-files.js";
import { removeFixtureDirectory } from "./helpers/remove-fixture-directory.js";

describe("exclude pattern normalization", () => {
	let tmpDir: string;

	beforeEach(() => {
		tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "aislop-source-excludes-"));
	});

	afterEach(async () => {
		await removeFixtureDirectory(tmpDir);
	});

	const createFile = (relativePath: string): void => {
		const absolutePath = path.join(tmpDir, relativePath);
		fs.mkdirSync(path.dirname(absolutePath), { recursive: true });
		fs.writeFileSync(absolutePath, "export const value = true;\n", "utf-8");
	};

	it.each([
		[".idea", ["src/app.ts"]],
		[".idea/", ["src/app.ts"]],
		["./.idea", ["src/app.ts"]],
		["apps/web/.idea", [".idea/project.ts", "src/app.ts"]],
	])("excludes dot-directory descendants for literal %s", (exclude, expectedFiles) => {
		createFile(".idea/project.ts");
		createFile("apps/web/.idea/workspace.ts");
		createFile("src/app.ts");

		const filtered = filterEnumeratedProjectFiles(
			tmpDir,
			[".idea/project.ts", "apps/web/.idea/workspace.ts", "src/app.ts"],
			[],
			[exclude],
		);

		expect(filtered.sort()).toEqual(expectedFiles.map((file) => path.join(tmpDir, file)).sort());
	});

	it("preserves root and nested dotfile exclusion", () => {
		createFile(".hidden.ts");
		createFile("src/.hidden.ts");
		createFile("src/app.ts");
		createFile("src/foo.hidden.ts");

		const filtered = filterEnumeratedProjectFiles(
			tmpDir,
			[".hidden.ts", "src/.hidden.ts", "src/app.ts", "src/foo.hidden.ts"],
			[],
			[".hidden.ts"],
		);

		expect(filtered).toEqual([
			path.join(tmpDir, "src/app.ts"),
			path.join(tmpDir, "src/foo.hidden.ts"),
		]);
	});

	it.each(["", "   ", "./", "/", "///"])("ignores empty or root-like exclusion %j", (exclude) => {
		createFile("src/app.ts");

		const filtered = filterEnumeratedProjectFiles(tmpDir, ["src/app.ts"], [], [exclude]);

		expect(filtered).toEqual([path.join(tmpDir, "src/app.ts")]);
	});

	it.each([256, 257])("handles a %i-character pattern without disabling scans", (patternLength) => {
		createFile("src/app.ts");
		createFile("src/types.d.ts");
		const pattern = "x".repeat(patternLength);
		const files = ["src/app.ts", "src/types.d.ts"];
		const absoluteFiles = files.map((file) => path.join(tmpDir, file));
		const expectedIncludeFiles = patternLength === 256 ? [] : absoluteFiles;
		const expectedDeclarationIncludes =
			patternLength === 256 ? [] : [path.join(tmpDir, "src/types.d.ts")];

		expect(filterEnumeratedProjectFiles(tmpDir, files, [], [pattern])).toEqual(absoluteFiles);
		expect(filterEnumeratedProjectFiles(tmpDir, files, [], [], [pattern])).toEqual(
			expectedIncludeFiles,
		);
		expect(filterProjectDeclarationFiles(tmpDir, files, [pattern])).toEqual([
			path.join(tmpDir, "src/types.d.ts"),
		]);
		expect(filterProjectDeclarationFiles(tmpDir, files, [], [pattern])).toEqual(
			expectedDeclarationIncludes,
		);
	});
	it.each([
		["src/f{1..10}.ts", "src/f10.ts", "src/f11.ts"],
		["src/f{01..03}.ts", "src/f02.ts", "src/f2.ts"],
		["src/f{1..5..2}.ts", "src/f3.ts", "src/f2.ts"],
		["!src/f{1..3}.ts", "src/f4.ts", "src/f1.ts"],
		["src/!(f{1..3}).ts", "src/f4.ts", "src/f1.ts"],
	])("preserves include/exclude range %s", (pattern, included, excluded) => {
		const files = [included, excluded];
		files.forEach(createFile);
		expect(filterEnumeratedProjectFiles(tmpDir, files, [], [], [pattern])).toEqual([
			path.join(tmpDir, included),
		]);
		expect(filterEnumeratedProjectFiles(tmpDir, files, [], [pattern])).toEqual([
			path.join(tmpDir, excluded),
		]);
	});
});
