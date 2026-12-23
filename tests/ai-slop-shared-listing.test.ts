import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { aiSlopEngine } from "../src/engines/ai-slop/index.js";
import type { EngineContext } from "../src/engines/types.js";
import {
	enumerateProjectFiles,
	withSharedProjectFileListing,
} from "../src/utils/project-file-list.js";
import { WALK_PRUNE_DIRECTORIES } from "../src/utils/source-file-policy.js";
import { removeFixtureDirectory } from "./helpers/remove-fixture-directory.js";

const { spawnSyncCalls } = vi.hoisted(() => ({ spawnSyncCalls: [] as string[][] }));

vi.mock("node:child_process", async (importOriginal) => {
	const actual = await importOriginal<typeof import("node:child_process")>();
	const spawnSync = ((command: string, commandArguments: string[], options: object) => {
		spawnSyncCalls.push([command, ...commandArguments]);
		return actual.spawnSync(command, commandArguments, options);
	}) as typeof actual.spawnSync;
	return { ...actual, default: { ...actual, spawnSync }, spawnSync };
});

const PROJECT_LISTING = ["git", "ls-files", "--cached", "--others", "--exclude-standard", "-z"];

const projectListingSpawns = (): number =>
	spawnSyncCalls.filter((call) => call.join(" ") === PROJECT_LISTING.join(" ")).length;

let rootDirectory: string;

const writeFile = (relativePath: string, contents: string): void => {
	const filePath = path.join(rootDirectory, relativePath);
	fs.mkdirSync(path.dirname(filePath), { recursive: true });
	fs.writeFileSync(filePath, contents);
};

beforeEach(() => {
	rootDirectory = fs.mkdtempSync(path.join(os.tmpdir(), "aislop-shared-listing-"));
	spawnSyncCalls.length = 0;
});

afterEach(async () => {
	await removeFixtureDirectory(rootDirectory);
});

describe("shared project listing", () => {
	it("lists the project once per ai-slop engine run, not once per detector", async () => {
		writeFile("src/app.ts", "export const value = 1;\n");
		writeFile("tests/app.test.ts", 'it("waits", async () => { await sleep(500); });\n');
		writeFile("src/style.css", ".unused { color: red; }\n");
		const context: EngineContext = {
			rootDirectory,
			languages: ["typescript", "python"],
			frameworks: [],
			installedTools: {},
			config: {
				quality: { maxFunctionLoc: 80, maxFileLoc: 400, maxNesting: 5, maxParams: 6 },
				security: { audit: false, auditTimeout: 0 },
				lint: { typecheck: false, expoDoctor: false },
			},
		};

		await aiSlopEngine.run(context);

		// One listing for the detectors plus at most one gitignore snapshot, which shares
		// the same git arguments; before the listing was shared this was about thirty.
		expect(projectListingSpawns()).toBeLessThanOrEqual(2);
	});

	it("answers later enumerations inside the scope from the first listing", async () => {
		writeFile("src/first.ts", "export {};\n");

		const [first, second] = await withSharedProjectFileListing(async () => {
			const before = enumerateProjectFiles(rootDirectory, WALK_PRUNE_DIRECTORIES);
			writeFile("src/second.ts", "export {};\n");
			return [before, enumerateProjectFiles(rootDirectory, WALK_PRUNE_DIRECTORIES)];
		});

		expect(first).toEqual(["src/first.ts"]);
		expect(second).toEqual(["src/first.ts"]);
		expect(projectListingSpawns()).toBe(1);
	});

	it("lists the tree afresh outside a scope and in each new scope", async () => {
		writeFile("src/first.ts", "export {};\n");
		await withSharedProjectFileListing(async () =>
			enumerateProjectFiles(rootDirectory, WALK_PRUNE_DIRECTORIES),
		);
		writeFile("src/second.ts", "export {};\n");

		const outside = enumerateProjectFiles(rootDirectory, WALK_PRUNE_DIRECTORIES);
		const nextScope = await withSharedProjectFileListing(async () =>
			enumerateProjectFiles(rootDirectory, WALK_PRUNE_DIRECTORIES),
		);

		expect(outside.sort()).toEqual(["src/first.ts", "src/second.ts"]);
		expect(nextScope.sort()).toEqual(["src/first.ts", "src/second.ts"]);
	});

	it("keeps separate listings for different prune sets in one scope", async () => {
		writeFile("src/app.ts", "export {};\n");
		writeFile("vendor/lib.ts", "export {};\n");

		const [pruned, unpruned] = await withSharedProjectFileListing(async () => [
			enumerateProjectFiles(rootDirectory, new Set(["vendor"])),
			enumerateProjectFiles(rootDirectory, new Set<string>()),
		]);

		expect(pruned).toEqual(["src/app.ts"]);
		expect(unpruned.sort()).toEqual(["src/app.ts", "vendor/lib.ts"]);
	});
});
