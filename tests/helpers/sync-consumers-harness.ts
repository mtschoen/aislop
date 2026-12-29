import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { afterAll, it as baseIt, vi } from "vitest";
import { disableAutoMaintenance } from "./disable-auto-maintenance.js";
import { removeFixtureDirectory } from "./remove-fixture-directory.js";
import { resolveBash } from "./resolve-bash.js";
import {
	FAKE_CURL_FUNCTION,
	fakeGitFunction,
	windowsJqFunction,
} from "./sync-consumers-stand-ins.js";

// Shared fixture for the sync_consumers.sh suites. Each suite file imports this
// module afresh (vitest isolates files), so the mutable paths below belong to one
// file's sequential cases while the files themselves run in parallel workers.

interface InheritedGitOverrides {
	forRoot: (temporaryRoot: string) => NodeJS.ProcessEnv;
}

export const it = baseIt.extend<{
	inheritedGitOverrides: InheritedGitOverrides;
	seedRepositories: boolean;
}>({
	inheritedGitOverrides: { forRoot: () => ({}) },
	seedRepositories: true,
});

export const itWithoutRepositories = it.extend({ seedRepositories: false });

const SCRIPT = path.resolve("scripts/sync_consumers.sh");
export const OLD_PIN = "a".repeat(40);
export const NEW_PIN = "b".repeat(40);
export const ARCHIVE_FILES = [
	"aislop-darwin-arm64.tar.gz",
	"aislop-linux-x64.tar.gz",
	"aislop-windows-x64.zip",
] as const;
export const ARCHIVE_DIGESTS = ARCHIVE_FILES.map(
	(file) => `${createHash("sha256").update(`fixture bytes for ${file}`).digest("hex")}  ${file}\n`,
).join("");
export const BRANCH = "chore/aislop-pin-bump";
const HAND_EDITED_TITLE = "fix: hand-edited title";

const BOT_USER_JSON = '{"login":"claude-code","email":"claude-code@llamabox.internal"}';

const BRANCH_RESPONSES = {
	"all-checks": '{"name":"main","enable_status_check":true,"status_check_contexts":["*"]}',
	"named-checks-only":
		'{"name":"main","enable_status_check":true,"status_check_contexts":["ci/build","ci/test"]}',
	"checks-disabled": '{"name":"main","enable_status_check":false,"status_check_contexts":["*"]}',
	unreadable: '{"message":"forbidden"}',
};

export let root: string;
export let bareDir: string;
export let workDir: string;
export let trapDir: string;
let requestLog: string;
let emptyConfigurationPath: string;

// Remove caller overrides before applying fixture-owned settings so Git cannot
// redirect repository operations or replace commit identities.
export const controlledGitEnvironment = (): NodeJS.ProcessEnv => ({
	...Object.fromEntries(
		Object.entries(process.env).filter(([name]) => !name.toUpperCase().startsWith("GIT_")),
	),
	GIT_CONFIG_NOSYSTEM: "1",
	GIT_CONFIG_GLOBAL: emptyConfigurationPath,
	GIT_ALLOW_PROTOCOL: "file",
	GIT_TERMINAL_PROMPT: "0",
});

export const git = (cwd: string, ...args: string[]): string => {
	const result = spawnSync("git", args, {
		cwd,
		encoding: "utf-8",
		env: controlledGitEnvironment(),
	});
	if (result.status !== 0) throw new Error(`git ${args.join(" ")} failed: ${result.stderr}`);
	return result.stdout.trim();
};

const commitFileIn = (
	repositoryDir: string,
	relativePath: string,
	content: string,
	message: string,
): void => {
	const target = path.join(repositoryDir, relativePath);
	fs.mkdirSync(path.dirname(target), { recursive: true });
	fs.writeFileSync(target, content);
	git(repositoryDir, "add", "-A");
	git(repositoryDir, "commit", "-q", "-m", message);
};

export const commitFile = (relativePath: string, content: string, message: string): void => {
	commitFileIn(workDir, relativePath, content, message);
};

export const bareGit = (...args: string[]): string => git(bareDir, ...args);

export const isAncestor = (ancestor: string, descendant: string): boolean =>
	spawnSync("git", ["merge-base", "--is-ancestor", ancestor, descendant], {
		cwd: bareDir,
		env: controlledGitEnvironment(),
	}).status === 0;

export const hasBranch = (branch: string): boolean =>
	spawnSync("git", ["--git-dir", bareDir, "rev-parse", "--verify", branch], {
		cwd: root,
		env: controlledGitEnvironment(),
	}).status === 0;

interface SyncResult {
	status: number | null;
	output: string;
	requests: string;
}

interface ConcurrentRefUpdate {
	ref: string;
	sha: string;
}

interface RunSyncOptions {
	currentPin?: string;
	currentDigests?: string;
	archiveFailure?: { file: string; mode: "404" | "transport" | "empty" };
	prCreateStatus?: number;
	labelExists?: boolean;
	twoConsumers?: boolean;
	failure?: {
		operation: "label-lookup" | "label-create" | "label-apply" | "merge";
		mode: "http" | "transport";
	};
	userStatus?: number;
	userJson?: string;
	branch?: "all-checks" | "named-checks-only" | "checks-disabled" | "unreadable";
	beforeUnshallow?: ConcurrentRefUpdate;
	beforePush?: ConcurrentRefUpdate;
}

export const stageConcurrentCommit = (
	relativePath: string,
	content: string,
	message: string,
): string => {
	commitFile(relativePath, content, message);
	const sha = git(workDir, "rev-parse", "HEAD");
	git(workDir, "push", "-q", "--force", "origin", `${sha}:refs/concurrent/staged`);
	return sha;
};

// Process creation through the MSYS runtime costs hundreds of milliseconds on a
// loaded Windows host, so the stand-ins are shell functions defined in the
// BASH_ENV file rather than scripts on PATH: bash sources that file before
// running sync_consumers.sh, and a function shadows any curl, jq or git on
// PATH (Git for Windows' bash puts its own /usr/bin, with a real curl, first).
const writeStandInEnvironment = (options: RunSyncOptions, hookOnceFile: string): string => {
	const definitions = [FAKE_CURL_FUNCTION, windowsJqFunction()];
	if (options.beforeUnshallow || options.beforePush) {
		definitions.push(fakeGitFunction);
		fs.writeFileSync(hookOnceFile, "1");
	}
	const bashEnvFile = path.join(root, "stand-ins.sh");
	fs.writeFileSync(bashEnvFile, definitions.join("\n"));
	return bashEnvFile;
};

export const runSync = (options: RunSyncOptions = {}): SyncResult => {
	const hookOnceFile = path.join(root, "hook-once");
	const bashEnvFile = writeStandInEnvironment(options, hookOnceFile);
	const bareUrl = `${pathToFileURL(path.dirname(bareDir)).href}/`;
	const result = spawnSync(resolveBash(), [SCRIPT, NEW_PIN], {
		encoding: "utf-8",
		env: {
			...controlledGitEnvironment(),
			BASH_ENV: bashEnvFile,
			FAKE_BARE_DIR: bareDir,
			FAKE_HOOK_ONCE: hookOnceFile,
			FAKE_BEFORE_UNSHALLOW_REF: options.beforeUnshallow?.ref ?? "",
			FAKE_BEFORE_UNSHALLOW_SHA: options.beforeUnshallow?.sha ?? "",
			FAKE_BEFORE_PUSH_REF: options.beforePush?.ref ?? "",
			FAKE_BEFORE_PUSH_SHA: options.beforePush?.sha ?? "",
			GITEA_TOKEN: "test-token",
			GITEA_URL: "http://gitea.test",
			SELF_REPO: "not-a-consumer",
			FAKE_REQUEST_LOG: requestLog,
			FAKE_PIN_CONTENT: Buffer.from(`${options.currentPin ?? OLD_PIN}\n`).toString("base64"),
			FAKE_DIGEST_CONTENT: Buffer.from(options.currentDigests ?? "").toString("base64"),
			FAKE_ARCHIVE_PIN: NEW_PIN,
			FAKE_ARCHIVE_FILES: ARCHIVE_FILES.join(" "),
			FAKE_ARCHIVE_FAILURE_FILE: options.archiveFailure?.file ?? "",
			FAKE_ARCHIVE_FAILURE_MODE: options.archiveFailure?.mode ?? "",
			FAKE_PR_TITLE: HAND_EDITED_TITLE,
			FAKE_PR_CREATE_STATUS: String(options.prCreateStatus ?? 409),
			FAKE_USER_STATUS: String(options.userStatus ?? 200),
			FAKE_USER_JSON: options.userJson ?? BOT_USER_JSON,
			FAKE_LABEL_EXISTS: options.labelExists === false ? "0" : "1",
			FAKE_TWO_CONSUMERS: options.twoConsumers ? "1" : "0",
			FAKE_FAILURE_OPERATION: options.failure?.operation ?? "",
			FAKE_FAILURE_MODE: options.failure?.mode ?? "",
			FAKE_BRANCH: BRANCH_RESPONSES[options.branch ?? "all-checks"],
			FAKE_BRANCH_STATUS: options.branch === "unreadable" ? "403" : "200",
			GIT_CONFIG_COUNT: "1",
			GIT_CONFIG_KEY_0: `url.${bareUrl}.insteadOf`,
			GIT_CONFIG_VALUE_0: "http://claude-code:test-token@gitea.test/schoen/",
		},
	});
	const requests = fs.existsSync(requestLog) ? fs.readFileSync(requestLog, "utf-8") : "";
	return { status: result.status, output: `${result.stdout}${result.stderr}`, requests };
};

interface SeedFixture {
	root: string;
	bareDir: string;
	workDir: string;
	bareUrl: string;
}

let seedFixture: SeedFixture | undefined;

const seedRepositoriesInto = (
	targetRoot: string,
	targetBareDir: string,
	targetWorkDir: string,
	targetTrapDir?: string,
): void => {
	if (targetTrapDir) {
		fs.mkdirSync(targetTrapDir, { recursive: true });
		git(targetTrapDir, "init", "-q", "--bare", "--initial-branch=main");
	}
	fs.mkdirSync(targetBareDir, { recursive: true });
	git(targetBareDir, "init", "-q", "--bare", "--initial-branch=main");
	disableAutoMaintenance(targetBareDir);
	git(targetRoot, "init", "-q", "--initial-branch=main", targetWorkDir);
	disableAutoMaintenance(path.join(targetWorkDir, ".git"));
	git(targetWorkDir, "config", "user.name", "tester");
	git(targetWorkDir, "config", "user.email", "tester@example.invalid");
	git(targetWorkDir, "remote", "add", "origin", pathToFileURL(targetBareDir).href);
	commitFileIn(targetWorkDir, ".aislop/fork-commit", `${OLD_PIN}\n`, "chore: initial pin");
	git(targetWorkDir, "push", "-q", "origin", "main");
};

const ensureSeedFixture = async (): Promise<SeedFixture> => {
	if (seedFixture) return seedFixture;
	const seedRoot = fs.mkdtempSync(path.join(os.tmpdir(), "aislop-sync-consumers-seed-"));
	const seedBareDir = path.join(seedRoot, "remote", "consumer.git");
	const seedWorkDir = path.join(seedRoot, "work");
	const previousEmptyConfigurationPath = emptyConfigurationPath;
	const seedEmptyConfigurationPath = path.join(seedRoot, "empty-git-config");
	fs.writeFileSync(seedEmptyConfigurationPath, "");
	emptyConfigurationPath = seedEmptyConfigurationPath;
	try {
		seedRepositoriesInto(seedRoot, seedBareDir, seedWorkDir);
	} catch (error) {
		await removeFixtureDirectory(seedRoot);
		throw error;
	} finally {
		emptyConfigurationPath = previousEmptyConfigurationPath;
	}
	seedFixture = {
		root: seedRoot,
		bareDir: seedBareDir,
		workDir: seedWorkDir,
		bareUrl: pathToFileURL(seedBareDir).href,
	};
	return seedFixture;
};

const copySeededRepositories = async (
	targetBareDir: string,
	targetWorkDir: string,
): Promise<void> => {
	const seed = await ensureSeedFixture();
	fs.mkdirSync(path.dirname(targetBareDir), { recursive: true });
	fs.cpSync(seed.bareDir, targetBareDir, { recursive: true });
	fs.cpSync(seed.workDir, targetWorkDir, { recursive: true });
	const workGitConfigPath = path.join(targetWorkDir, ".git", "config");
	const originalConfig = fs.readFileSync(workGitConfigPath, "utf-8");
	const updatedConfig = originalConfig.replaceAll(seed.bareUrl, pathToFileURL(targetBareDir).href);
	if (updatedConfig === originalConfig) {
		throw new Error(`Failed to rewrite origin URL in ${workGitConfigPath}`);
	}
	fs.writeFileSync(workGitConfigPath, updatedConfig);
};

export const pushBranch = (): void => {
	git(workDir, "push", "-q", "--force", "origin", `HEAD:refs/heads/${BRANCH}`);
};

// Call once at the top level of each suite file.
export const registerSyncConsumersFixture = (): void => {
	it.beforeEach(async ({ inheritedGitOverrides, seedRepositories }) => {
		root = fs.mkdtempSync(path.join(os.tmpdir(), "aislop-sync-consumers-"));
		bareDir = path.join(root, "remote", "consumer.git");
		workDir = path.join(root, "work");
		trapDir = path.join(root, "trap-remote", "consumer.git");
		requestLog = path.join(root, "requests.log");
		emptyConfigurationPath = path.join(root, "empty-git-config");
		fs.writeFileSync(emptyConfigurationPath, "");
		const overrides = inheritedGitOverrides.forRoot(root);
		for (const [name, value] of Object.entries(overrides)) {
			if (value !== undefined) vi.stubEnv(name, value);
		}
		if (!seedRepositories) return;
		if (Object.keys(overrides).length > 0) {
			seedRepositoriesInto(root, bareDir, workDir, trapDir);
		} else {
			await copySeededRepositories(bareDir, workDir);
		}
	});

	it.afterEach(async () => {
		vi.unstubAllEnvs();
		await removeFixtureDirectory(root);
	});

	afterAll(async () => {
		if (!seedFixture) return;
		await removeFixtureDirectory(seedFixture.root);
		seedFixture = undefined;
	});
};
