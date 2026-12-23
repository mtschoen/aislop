import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { findBlockingRemovals } from "./helpers/find-blocking-removals.js";

const testsDirectory = path.dirname(fileURLToPath(import.meta.url));
const removal = "fs.rmSync(directory, { recursive: true, force: true })";

describe("fixture removal in test teardowns", () => {
	it("finds recursive rmSync in hooks and finally blocks", () => {
		const text = [
			`afterEach(() => ${removal});`,
			`it.afterEach(() => { for (const directory of created) ${removal}; });`,
			`beforeAll(() => { try { seed(); } catch { ${removal}; } });`,
			`it("case", () => { try { run(); } finally { ${removal}; } });`,
		].join("\n");
		expect(findBlockingRemovals("sample.test.ts", text)).toEqual([1, 2, 3, 4]);
	});

	it("leaves single files and test-body arrangement alone", () => {
		const text = [
			`afterEach(() => fs.rmSync(file, { force: true }));`,
			`it("case", () => { ${removal}; });`,
			`afterEach(() => removeFixtureDirectory(directory));`,
		].join("\n");
		expect(findBlockingRemovals("sample.test.ts", text)).toEqual([]);
	});

	it("has none in this suite, use removeFixtureDirectory instead", () => {
		const found = fs
			.readdirSync(testsDirectory, { recursive: true, encoding: "utf8" })
			.filter((name) => name.endsWith(".ts") || name.endsWith(".tsx"))
			.flatMap((name) => {
				const text = fs.readFileSync(path.join(testsDirectory, name), "utf8");
				return findBlockingRemovals(name, text).map(
					(line) => `${name.replaceAll("\\", "/")}:${line}`,
				);
			});
		expect(found).toEqual([]);
	});
});
