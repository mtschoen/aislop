import { createHash } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { parse } from "yaml";
import { publishArchive, validateStage } from "../scripts/build-scanner-archive.mjs";
import { readManifest } from "../scripts/install-analyzers.mjs";
import { removeFixtureDirectory } from "./helpers/remove-fixture-directory.js";

const commit = "a".repeat(40);

describe("consumer sync workflow ordering (issue 330)", () => {
	it("syncs after publication only for pushes to the fork integration branch", () => {
		const workflow = parse(fs.readFileSync(".gitea/workflows/publish-scanner.yml", "utf8"));
		expect(workflow.on.push.branches).toEqual(["schoen/main"]);
		expect(workflow.jobs["sync-consumers"]).toMatchObject({
			needs: "archive",
			if: "success() && github.event_name == 'push' && github.ref == 'refs/heads/schoen/main'",
		});
	});

	it("retains only manual dispatch in the standalone workflow", () => {
		const workflow = parse(fs.readFileSync(".gitea/workflows/sync-consumers.yml", "utf8"));
		expect(Object.keys(workflow.on)).toEqual(["workflow_dispatch"]);
	});
});

describe("scanner archive payload", () => {
	const manifest = readManifest();
	let stage: string;
	const metadata = (buildInfo: object) =>
		fs.writeFileSync(path.join(stage, "dist/build-info.json"), JSON.stringify(buildInfo));

	beforeEach(() => {
		stage = fs.mkdtempSync(path.join(os.tmpdir(), "scanner-payload-"));
		for (const file of [
			"dist/cli.js",
			"node_modules/typescript/package.json",
			"package.json",
			"tools/grammars/tree-sitter-c_sharp.wasm",
			"tools/jb/aislop.DotSettings",
		]) {
			const destination = path.join(stage, file);
			fs.mkdirSync(path.dirname(destination), { recursive: true });
			fs.writeFileSync(destination, "");
		}
		const analyzers = path.join(stage, "tools/analyzers");
		fs.mkdirSync(analyzers);
		// Use the real manifest's file set, with digests of small fixture bytes.
		for (const entry of manifest.packages) {
			for (const name of Object.keys(entry.assemblies)) {
				fs.writeFileSync(path.join(analyzers, name), name);
				entry.assemblies[name] = createHash("sha256").update(name).digest("hex");
			}
		}
		metadata({ commit });
	});

	afterEach(() => removeFixtureDirectory(stage));

	it("accepts all four pinned assemblies and the matching build commit", async () => {
		await expect(validateStage(stage, commit, manifest)).resolves.toMatchObject({ commit });
	});

	it("rejects a missing bundled DLL (issue 329)", async () => {
		fs.unlinkSync(path.join(stage, "tools/analyzers/IDisposableAnalyzers.dll"));
		await expect(validateStage(stage, commit, manifest)).rejects.toThrow(/pinned analyzer DLLs/);
	});

	it.each([{ commit: "b".repeat(40) }, {}])("rejects build metadata %j", async (buildInfo) => {
		metadata(buildInfo);
		await expect(validateStage(stage, commit, manifest)).rejects.toThrow(/build commit/);
	});
});

describe("immutable scanner publication", () => {
	const archive = Buffer.from("verified scanner archive");
	const differentArchive = Buffer.from("different");
	const file = "aislop-windows-x64.zip";
	const server = "https://forge.example";
	const endpoint = `${server}/api/packages/schoen/generic/aislop/${commit}/${file}`;
	const push = {
		event: "push",
		ref: "refs/heads/schoen/main",
		commit,
		server,
		token: "test-token",
	};

	it.each([
		{ name: "new file", put: 201, get: 200, body: archive },
		{ name: "identical conflict", put: 409, get: 200, body: archive },
		{
			name: "different conflict fails with both digests (issue 329)",
			put: 409,
			get: 200,
			body: differentArchive,
			error: new RegExp(
				`HTTP 409.*different bytes.*published ${createHash("sha256").update(differentArchive).digest("hex")}, local ${createHash("sha256").update(archive).digest("hex")}`,
			),
		},
		{
			name: "mismatch after create fails",
			put: 201,
			get: 200,
			body: differentArchive,
			error: /HTTP 201.*different bytes/,
		},
		{ name: "public read denied", put: 201, get: 401, error: /anonymous GET.*HTTP 401/ },
		{ name: "write denied", put: 403, error: /HTTP 403.*AISLOP_PACKAGE_TOKEN.*write:package/ },
		{
			name: "Gitea quota exceeded",
			put: 403,
			putBody: "maximum allowed package storage quota exceeded",
			error: /HTTP 403.*quota exceeded/,
		},
		{ name: "payload too large", put: 413, error: /HTTP 413/ },
		{ name: "uncertain write", put: null, get: 200, body: archive },
		{ name: "uncertain write without readback", put: 504, get: 404, error: /HTTP 504.*HTTP 404/ },
	])("$name", async ({ put, putBody, get, body, error }) => {
		const warnSpy = vi.spyOn(console, "warn").mockImplementation(() => {});
		const requests: string[] = [];
		const request: typeof fetch = async (url, options = {}) => {
			expect(String(url)).toBe(endpoint);
			const headers = new Headers(options.headers);
			if (options.method === "GET") {
				requests.push("GET");
				expect(headers.has("authorization")).toBe(false);
				expect(headers.has("cookie")).toBe(false);
				return new Response(body, { status: get });
			}
			expect(options.method).toBe("PUT");
			requests.push("PUT");
			expect(headers.get("authorization")).toBe("token test-token");
			expect(options.body).toEqual(archive);
			if (put === null) throw new TypeError("connection reset");
			return new Response(putBody, { status: put });
		};
		try {
			const result = publishArchive(push, file, archive, request);
			if (error) await expect(result).rejects.toThrow(error);
			else await expect(result).resolves.toBe(true);
			expect(requests).toEqual(get ? ["PUT", "GET"] : ["PUT"]);
			expect(warnSpy).not.toHaveBeenCalled();
		} finally {
			warnSpy.mockRestore();
		}
	});

	it("fails before contacting the registry when the package secret is missing", async () => {
		const request: typeof fetch = () => Promise.reject(new Error("unexpected registry request"));
		await expect(publishArchive({ ...push, token: "" }, file, archive, request)).rejects.toThrow(
			/Missing AISLOP_PACKAGE_TOKEN/,
		);
	});

	it.each([
		{ event: "pull_request", ref: "refs/heads/schoen/main" },
		{ event: "push", ref: "refs/heads/pr-crew/branch" },
	])("makes no registry request from $event on $ref", async (event) => {
		const request: typeof fetch = () => Promise.reject(new Error("unexpected registry request"));
		await expect(publishArchive({ ...push, ...event }, file, archive, request)).resolves.toBe(
			false,
		);
	});
});
