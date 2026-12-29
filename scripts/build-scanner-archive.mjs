import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";

const buildInfoFile = "dist/build-info.json";
const toolFiles = [
	"tools/grammars/tree-sitter-c_sharp.wasm",
	"tools/jb/aislop.DotSettings",
];
const targets = {
	"linux-x64": "aislop-linux-x64.tar.gz",
	"darwin-arm64": "aislop-darwin-arm64.tar.gz",
	"win32-x64": "aislop-windows-x64.zip",
};

export async function validateStage(stage, commit, manifest) {
	const { isInstalled, readManifest } = await import("./install-analyzers.mjs");
	const metadata = path.join(stage, buildInfoFile);
	assert.ok(fs.existsSync(metadata), "Missing build commit metadata");
	const buildInfo = JSON.parse(fs.readFileSync(metadata, "utf8"));
	assert.equal(buildInfo?.commit, commit, "Unexpected build commit in dist/build-info.json");
	assert.ok(
		isInstalled(manifest ?? readManifest(), path.join(stage, "tools/analyzers")),
		"Missing or invalid pinned analyzer DLLs in tools/analyzers",
	);
	for (const file of ["dist/cli.js", "package.json", ...toolFiles]) {
		assert.ok(fs.statSync(path.join(stage, file)).isFile(), `Missing archive file: ${file}`);
	}
	assert.ok(fs.statSync(path.join(stage, "node_modules")).isDirectory(), "Missing production dependencies");
	return buildInfo;
}

const sha256 = (bytes) => createHash("sha256").update(bytes).digest("hex");
const canPublish = ({ event, ref }) => event === "push" && ref === "refs/heads/schoen/main";
const assertCommit = (commit) => assert.match(commit, /^[0-9a-f]{40}$/, "Expected a full event commit");

export async function publishArchive(context, filename, archive, request = fetch) {
	if (!canPublish(context)) return false;
	const { commit, server, token } = context;
	assertCommit(commit);
	assert.ok(Object.values(targets).includes(filename), "Unknown scanner archive filename");
	assert.ok(token?.trim(), "Missing AISLOP_PACKAGE_TOKEN (requires write:package for the schoen package namespace)");
	const url = new URL(`/api/packages/schoen/generic/aislop/${commit}/${filename}`, server);
	let upload;
	let result = "PUT did not return a response";
	try {
		upload = await request(url, {
			method: "PUT",
			headers: { Authorization: `token ${token}`, "Content-Type": "application/octet-stream" },
			body: archive,
			redirect: "error",
			signal: AbortSignal.timeout(120_000),
		});
		result = `PUT HTTP ${upload.status}`;
	} catch (error) {
		result = `PUT did not return a response: ${error.message}`;
	}

	if (upload?.status === 403) {
		// Gitea also returns 403 for package count, type size, and storage limits.
		const response = (await upload.text()).trim();
		if (/^maximum allowed package (type size|storage quota|count) exceeded$/.test(response)) {
			throw new Error(`${result}: ${response}`);
		}
	}
	if (upload?.status === 401 || upload?.status === 403) {
		throw new Error(`${result}: AISLOP_PACKAGE_TOKEN needs write:package and permission for the schoen package namespace`);
	}
	if (upload && ![201, 408, 409].includes(upload.status) && upload.status < 500) {
		throw new Error(`${result}: registry refused ${filename}`);
	}
	// A lost response or conflict may already have committed the file. Do not write again.
	const download = await request(url, {
		method: "GET",
		credentials: "omit",
		cache: "no-store",
		signal: AbortSignal.timeout(120_000),
	}).catch((error) => {
		throw new Error(`${result}; anonymous GET failed: ${error.message}`);
	});
	assert.equal(download.status, 200, `${result}; anonymous GET returned HTTP ${download.status}`);
	const publishedDigest = sha256(Buffer.from(await download.arrayBuffer()));
	const builtDigest = sha256(archive);
	if (publishedDigest !== builtDigest) {
		assert.fail(
			`${result}; anonymous GET returned different bytes for ${filename} (published ${publishedDigest}, local ${builtDigest})`,
		);
	}
	return true;
}

function run(command, args, cwd, options = {}) {
	const result = spawnSync(command, args, {
		cwd,
		encoding: "utf8",
		stdio: "inherit",
		...options,
	});
	if (result.error) throw result.error;
	const expected = options.stdio === "pipe" && command === process.execPath ? [0, 1] : [0];
	assert.ok(expected.includes(result.status), `${command} ${args[0]} failed (${result.signal ?? result.status})`);
	return result.stdout?.trim();
}

function pnpm(args, cwd) {
	const env = {
		...process.env,
		COREPACK_ENABLE_NETWORK: "0",
		npm_config_manage_package_manager_versions: "false",
	};
	delete env.COMMIT;
	delete env.VERSION;
	// On Windows the preprovisioned command may be a .cmd shim.
	return run("pnpm", args, cwd, {
		env,
		shell: process.platform === "win32",
		stdio: args[0] === "--version" ? "pipe" : "inherit",
	});
}

function packageManifest(source) {
	const bytes = fs.readFileSync(path.join(source, "package.json"));
	const manifest = JSON.parse(bytes.toString("utf8"));
	const pin = /^pnpm@(\d+\.\d+\.\d+)$/.exec(manifest.packageManager)?.[1];
	assert.ok(pin, "packageManager must pin an exact pnpm version");
	assert.equal(pnpm(["--version"], source), pin, `Preprovision pnpm ${pin} on the runner`);
	return { bytes, manifest };
}

function stagePayload(source, stage, { bytes, manifest }) {
	const workspace = fs.readFileSync(path.join(source, "pnpm-workspace.yaml"), "utf8");
	fs.writeFileSync(
		path.join(stage, "pnpm-workspace.yaml"),
		`${workspace}\nnodeLinker: hoisted\npackageImportMethod: copy\n`,
	);
	fs.copyFileSync(path.join(source, "pnpm-lock.yaml"), path.join(stage, "pnpm-lock.yaml"));
	delete manifest.scripts.prepare;
	const packageFile = path.join(stage, "package.json");
	fs.writeFileSync(packageFile, JSON.stringify(manifest));
	pnpm(["install", "--prod", "--frozen-lockfile", "--offline"], stage);
	fs.writeFileSync(packageFile, bytes);

	// The CLI resolves dependencies by package; pnpm's executable shims can
	// embed the absolute staging path. Keep package binaries, not the shims.
	fs.rmSync(path.join(stage, "node_modules/.bin"), { recursive: true, force: true });
	for (const file of [".modules.yaml", ".pnpm-workspace-state-v1.json", ".pnpm/lock.yaml"]) {
		fs.rmSync(path.join(stage, "node_modules", file), { force: true });
	}
	for (const file of ["dist", ...toolFiles]) {
		fs.mkdirSync(path.dirname(path.join(stage, file)), { recursive: true });
		fs.cpSync(path.join(source, file), path.join(stage, file), { recursive: true });
	}
	const analyzers = "tools/analyzers";
	for (const name of fs.readdirSync(path.join(source, analyzers)).filter((name) => name.endsWith(".dll"))) {
		fs.mkdirSync(path.join(stage, analyzers), { recursive: true });
		fs.copyFileSync(path.join(source, analyzers, name), path.join(stage, analyzers, name));
	}
}

function archiveMembers(stage) {
	return ["dist", "node_modules", "package.json", "tools"].flatMap((root) => {
		const directory = path.join(stage, root);
		if (!fs.statSync(directory).isDirectory()) return [root];
		const entries = fs.readdirSync(directory, { recursive: true, withFileTypes: true });
		return [root, ...entries.map((entry) =>
			path.relative(stage, path.join(entry.parentPath, entry.name)).split(path.sep).join("/"),
		).sort()];
	});
}

const systemTar = process.platform === "win32"
	? path.join(process.env.SystemRoot, "System32", "tar.exe")
	: "tar";

async function pack(stage, archive, timestamp) {
	const { create } = await import("tar");
	const zip = archive.endsWith(".zip");
	const intermediate = path.join(path.dirname(archive), "normalized.tar");
	await create({
		cwd: stage,
		file: zip ? intermediate : archive,
		gzip: !zip,
		portable: true,
		strict: true,
		noDirRecurse: true,
		onWriteEntry(entry) {
			entry.mtime = timestamp;
			entry.mode = entry.type === "Directory" || (entry.mode & 0o111) ? 0o755 : 0o644;
		},
	}, archiveMembers(stage));
	if (zip) {
		// Feeding bsdtar normalized headers avoids DOS/UT timestamps from NTFS.
		run(systemTar, ["--format=zip", "-cf", path.basename(archive), "@normalized.tar"], path.dirname(archive), {
			env: { ...process.env, TZ: "UTC0" },
		});
		fs.unlinkSync(intermediate);
	}
}

async function buildArchive(source, directory, filename, commit, timestamp) {
	const stage = fs.mkdtempSync(path.join(directory, "stage-"));
	try {
		assert.equal(run("git", ["rev-parse", "HEAD"], source, { stdio: "pipe" }), commit, "Checkout HEAD differs from event commit");
		const manifest = packageManifest(source);
		pnpm(["install", "--prefer-offline", "--frozen-lockfile"], source);
		stagePayload(source, stage, manifest);
		const buildInfo = await validateStage(stage, commit);
		buildInfo.builtAt = timestamp.toISOString();
		fs.writeFileSync(path.join(stage, buildInfoFile), `${JSON.stringify(buildInfo)}\n`);
		const archive = path.join(directory, filename);
		await pack(stage, archive, timestamp);
		return archive;
	} finally {
		fs.rmSync(stage, { recursive: true, force: true });
	}
}

async function verifyArchive(archive, directory, source, commit) {
	const extracted = path.join(directory, "extracted");
	const fixture = path.join(directory, "fixture");
	fs.mkdirSync(extracted);
	run(systemTar, ["-xf", archive], extracted);
	await validateStage(extracted, commit);
	const fixtureSource = path.join(source, "tests/fixtures/dotnet/sample-project");
	fs.mkdirSync(fixture);
	for (const file of fs.readdirSync(fixtureSource).filter((name) => name !== "bin" && name !== "obj")) {
		fs.cpSync(path.join(fixtureSource, file), path.join(fixture, file), { recursive: true });
	}
	fs.copyFileSync(path.join(source, "global.json"), path.join(fixture, "global.json"));
	run("dotnet", ["restore", "Sample.csproj", "--locked-mode"], fixture);
	run("dotnet", ["build", "Sample.csproj", "--no-restore"], fixture);
	const env = { ...process.env, AISLOP_NO_TELEMETRY: "1" };
	delete env.NODE_PATH;
	delete env.NODE_OPTIONS;
	const report = JSON.parse(run(
		process.execPath,
		["--no-global-search-paths", path.join(extracted, "dist/cli.js"), "scan", fixture, "--json"],
		fixture,
		{ env, stdio: "pipe" },
	));
	checkScan(report);
	console.log(`Relocated ${path.basename(archive)}: 2 analyzers ran; ${report.diagnostics.length} diagnostics, including AsyncFixer03 and IDISP001 on Bad.cs.`);
}

function checkScan(report) {
	assert.equal(report.schemaVersion, "2", "Unexpected scan schema");
	for (const [name, engine] of Object.entries(report.engines)) {
		assert.notEqual(engine.failed, true, `${name}: engine failed`);
		assert.deepEqual(engine.failures ?? [], [], `${name}: tool failures`);
		assert.deepEqual(engine.missingTools ?? [], [], `${name}: missing tools`);
	}
	const lint = report.engines.lint;
	assert.equal(lint?.skipped, false, "Lint engine did not run");
	assert.equal(lint.executions.length, 2, "Expected exactly two analyzer records");
	for (const tool of ["jb inspectcode", "roslynator"]) {
		const records = lint.executions.filter((entry) => entry.tool === tool);
		assert.equal(records.length, 1, `${tool}: expected one execution`);
		const [execution] = records;
		assert.equal(execution.status, "ran", `${tool}: ${execution.reason ?? execution.status}`);
		assert.ok(execution.targets.includes("Sample.csproj"), `${tool}: fixture not targeted`);
		assert.ok(execution.analyzedProjects.includes("Sample.csproj"), `${tool}: fixture not analyzed`);
		assert.ok(!execution.excludedProjects.includes("Sample.csproj"), `${tool}: fixture excluded`);
	}
	for (const rule of ["dotnet/AsyncFixer03", "dotnet/IDISP001"]) {
		assert.ok(report.diagnostics.some((diagnostic) =>
			diagnostic.engine === "lint" && diagnostic.filePath === "Bad.cs" && diagnostic.rule === rule,
		), `Expected ${rule} on Bad.cs`);
	}
}

async function main([operation, target, argument]) {
	const filename = targets[target];
	assert.ok(Object.hasOwn(targets, target), "Expected linux-x64, darwin-arm64 or win32-x64");
	assert.equal(`${process.platform}-${process.arch}`, target, "Runner does not match expected platform");
	const env = process.env;
	const commit = env.SCANNER_COMMIT ?? env.GITHUB_SHA;
	assertCommit(commit);
	if (operation === "publish") {
		const context = {
			event: env.GITHUB_EVENT_NAME,
			ref: env.GITHUB_REF,
			commit,
			server: env.GITHUB_SERVER_URL,
			token: env.AISLOP_PACKAGE_TOKEN,
		};
		assert.ok(canPublish(context), "Publication requires a push to refs/heads/schoen/main");
		assert.equal(path.basename(argument), filename, "Unexpected archive name");
		await publishArchive(context, filename, fs.readFileSync(argument));
		console.log(`Verified immutable archive in registry: ${commit}/${filename}`);
		return;
	}
	assert.equal(operation, "build", "Expected build or publish");
	const source = process.cwd();
	const timestamp = new Date(run("git", ["show", "-s", "--format=%cI", commit], source, { stdio: "pipe" }));
	const directory = fs.mkdtempSync(path.join(env.RUNNER_TEMP ?? os.tmpdir(), "aislop-archive-"));
	const scratch = fs.mkdtempSync(path.join(directory, "verify-"));
	try {
		const archive = await buildArchive(source, directory, filename, commit, timestamp);
		const bytes = fs.readFileSync(archive);
		if (env.GITHUB_EVENT_NAME === "pull_request") {
			const clone = path.join(scratch, "checkout");
			run("git", ["clone", "--quiet", "--shared", "--no-checkout", source, clone], scratch);
			run("git", ["checkout", "--quiet", "--detach", commit], clone);
			// Both builds verify the same manifest-pinned bytes; reuse them to
			// avoid a second NuGet download during the independent compile.
			fs.cpSync(path.join(source, "tools/analyzers"), path.join(clone, "tools/analyzers"), { recursive: true });
			const replica = await buildArchive(clone, scratch, filename, commit, timestamp);
			assert.ok(bytes.equals(fs.readFileSync(replica)), `Independent ${filename} builds differ`);
			console.log(`Independent ${filename} builds match byte for byte.`);
		}
		await verifyArchive(archive, scratch, source, commit);
		console.log(`${commit}/${filename}: ${bytes.length} bytes, SHA-256 ${sha256(bytes)} (${archive})`);
		if (env.GITHUB_OUTPUT) fs.appendFileSync(env.GITHUB_OUTPUT, `archive=${archive}\n`);
	} catch (error) {
		fs.rmSync(path.join(directory, filename), { force: true });
		throw error;
	} finally {
		fs.rmSync(scratch, { recursive: true, force: true });
	}
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
	main(process.argv.slice(2)).catch((error) => {
		console.error(`[scanner archive] ${error.message}`);
		process.exitCode = 1;
	});
}
