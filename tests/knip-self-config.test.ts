import fs from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";

const repositoryRoot = path.resolve(__dirname, "..");

describe("repository knip.json", () => {
	it("ignores only bwrap, the optional host sandbox binary probed by the benchmark tests", () => {
		const knipConfig = JSON.parse(fs.readFileSync(path.join(repositoryRoot, "knip.json"), "utf8"));
		expect(knipConfig.ignoreBinaries).toEqual(["bwrap"]);
	});
});
