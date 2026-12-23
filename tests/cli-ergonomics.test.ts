import { execFileSync, spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { removeFixtureDirectory } from "./helpers/remove-fixture-directory.js";
import { makeStandaloneTempDir } from "./helpers/standalone-temp.js";

const CLI = path.resolve("dist/cli.js");
const PKG_VERSION = (
	JSON.parse(readFileSync(path.resolve("package.json"), "utf8")) as { version: string }
).version;

const controlledGitEnvironment = (root: string): NodeJS.ProcessEnv => ({
	...Object.fromEntries(
		Object.entries(process.env).filter(([name]) => !name.toUpperCase().startsWith("GIT_")),
	),
	GIT_CONFIG_NOSYSTEM: "1",
	GIT_CONFIG_GLOBAL: path.join(root, ".aislop-test-gitconfig"),
	GIT_TERMINAL_PROMPT: "0",
});

const runCli = (args: string[], cwd?: string) =>
	spawnSync(process.execPath, [CLI, ...args], {
		encoding: "utf8",
		...(cwd ? { cwd } : {}),
		env: {
			...controlledGitEnvironment(cwd ?? process.cwd()),
			AISLOP_NO_TELEMETRY: "1",
			AISLOP_NO_UPDATE_NOTIFIER: "1",
			DO_NOT_TRACK: "1",
			CI: "1",
			NO_COLOR: "1",
		},
	});

const PUBLIC_HELP_COMMANDS: string[][] = [
	["--help"],
	["scan", "--help"],
	["fix", "--help"],
	["agent", "--help"],
	["agent", "plan", "--help"],
	["agent", "providers", "--help"],
	["agent", "connect", "--help"],
	["agent", "use", "--help"],
	["agent", "switch", "--help"],
	["agent", "monitor", "--help"],
	["agent", "monitor", "list", "--help"],
	["agent", "monitor", "show", "--help"],
	["agent", "monitor", "stop", "--help"],
	["agent", "sessions", "--help"],
	["agent", "show", "--help"],
	["agent", "apply", "--help"],
	["agent", "watch", "--help"],
	["agent", "stop", "--help"],
	["ci", "--help"],
	["init", "--help"],
	["doctor", "--help"],
	["rules", "--help"],
	["hook", "--help"],
	["hooks", "--help"],
	["hook", "install", "--help"],
	["hook", "uninstall", "--help"],
	["hook", "status", "--help"],
	["hook", "baseline", "--help"],
	["install", "--help"],
	["install", "hooks", "--help"],
	["uninstall", "--help"],
	["uninstall", "hooks", "--help"],
	["baseline", "--help"],
	["baseline", "write", "--help"],
	["baseline", "prune", "--help"],
	["badge", "--help"],
	["trend", "--help"],
	["trends", "--help"],
	["update", "--help"],
	["upgrade", "--help"],
	["version", "--help"],
	["commands", "--help"],
];

const CORE_HELP_EXPECTATIONS: Readonly<Record<string, readonly string[]>> = {
	"aislop scan --help": [
		"Score a project and print findings",
		"--changes",
		"--staged",
		"--base <ref>",
		"--include <patterns>",
		"--exclude <patterns>",
	],
	"aislop fix --help": [
		"Auto-fix findings or hand off to a coding agent",
		"--safe",
		"--dry-run",
		"--changes",
		"--staged",
		"--base <ref>",
		"--claude",
		"--codex",
		"--opencode",
		"--crush",
	],
	"aislop ci --help": [
		"Run the quality gate for CI",
		"--changes",
		"--staged",
		"--base <ref>",
		"--human",
		"--sarif",
	],
	"aislop init --help": ["Create aislop config and optional CI workflow", "--strict"],
	"aislop rules --help": ["Explain rules, severity, and fix mode", "--search"],
	"aislop badge --help": [
		"Print score badge URL and README markdown",
		"--owner <owner>",
		"--repo <repo>",
		"--json",
	],
	"aislop trend --help": ["Show local score history", "--limit <n>"],
	"aislop trends --help": ["Show local score history", "--limit <n>"],
	"aislop update --help": ["Check npm for the latest aislop version", "upgrade"],
};

const fixtureRoots: string[] = [];

const git = (cwd: string, args: string[]) =>
	execFileSync("git", ["-c", "commit.gpgsign=false", ...args], {
		cwd,
		env: controlledGitEnvironment(cwd),
		stdio: "ignore",
	});

// A standalone project: commands that read the working directory must not see the checkout
// the tests run from, whose contents, hooks and agent settings vary.
const makeProject = (): string => {
	const root = makeStandaloneTempDir("aislop-ergonomics-");
	fixtureRoots.push(root);
	writeFileSync(path.join(root, ".aislop-test-gitconfig"), "");
	return root;
};

const makeGitProject = (): string => {
	const root = makeProject();
	git(root, ["init", "-q"]);
	return root;
};

const makeGitProjectWithChanges = (): { root: string; changedFileCount: number } => {
	const root = makeGitProject();
	git(root, ["config", "user.email", "test@example.com"]);
	git(root, ["config", "user.name", "test"]);
	writeFileSync(path.join(root, "first.ts"), "export const first = 1;\n");
	writeFileSync(path.join(root, "second.ts"), "export const second = 2;\n");
	git(root, ["add", "."]);
	git(root, ["commit", "-q", "-m", "seed"]);
	writeFileSync(path.join(root, "first.ts"), "export const first = 10;\n");
	writeFileSync(path.join(root, "third.ts"), "export const third = 3;\n");
	return { root, changedFileCount: 2 };
};

describe("cli ergonomics", () => {
	afterEach(async () => {
		for (const root of fixtureRoots.splice(0)) await removeFixtureDirectory(root);
	});

	it("uses the installed command in top-level help and keeps npx for one-off latest runs", () => {
		const result = runCli(["--help"]);

		expect(result.status).toBe(0);
		expect(result.stdout).toContain("the quality gate for agentic coding");
		expect(result.stdout).not.toContain("The unified code quality CLI");
		expect(result.stdout).toContain("scan [options] [directory]");
		expect(result.stdout).toContain("Score this project and show findings");
		expect(result.stdout).toContain("aislop ci");
		expect(result.stdout).toContain("aislop agent");
		expect(result.stdout).toContain("--safe");
		expect(result.stdout).toContain(".aislopignore");
		expect(result.stdout).toContain("aislop commands");
		expect(result.stdout).toContain("aislop hook install --claude");
		expect(result.stdout).toContain("aislop install hooks");
		expect(result.stdout).toContain("npx aislop@latest scan");
		expect(result.stdout).not.toContain("Run npx aislop scan");
	});

	it("treats version as a first-class command instead of a directory scan", () => {
		const result = runCli(["version"]);

		expect(result.status).toBe(0);
		expect(result.stdout.trim()).toBe(PKG_VERSION);
		expect(result.stderr).not.toContain("Path does not exist");
	});

	it("supports the conventional -V version alias", () => {
		const result = runCli(["-V"]);

		expect(result.status).toBe(0);
		expect(result.stdout.trim()).toBe(PKG_VERSION);
		expect(result.stderr).not.toContain("unknown option");
	});

	it("returns non-zero for a missing fix target", async () => {
		const tempRoot = mkdtempSync(path.join(tmpdir(), "aislop-fix-target-"));
		const missingPath = path.join(tempRoot, "missing");

		try {
			const missing = runCli(["fix", missingPath]);
			expect(missing.status).toBe(1);
			expect(`${missing.stdout}${missing.stderr}`).toContain(`Path does not exist: ${missingPath}`);
		} finally {
			await removeFixtureDirectory(tempRoot);
		}
	}, 60_000);

	it("returns non-zero for a non-directory fix target", async () => {
		const tempRoot = mkdtempSync(path.join(tmpdir(), "aislop-fix-target-"));
		const filePath = path.join(tempRoot, "not-a-directory");

		try {
			writeFileSync(filePath, "");
			const file = runCli(["fix", filePath]);
			expect(file.status).toBe(1);
			expect(`${file.stdout}${file.stderr}`).toContain(`Not a directory: ${filePath}`);
		} finally {
			await removeFixtureDirectory(tempRoot);
		}
	}, 60_000);

	it("keeps a zero exit code for valid fix targets", async () => {
		const projectDir = mkdtempSync(path.join(tmpdir(), "aislop-fix-project-"));

		try {
			const result = runCli(["fix", projectDir, "--safe"]);
			expect(result.status).toBe(0);
			expect(`${result.stdout}${result.stderr}`).not.toContain("Path does not exist");
			expect(`${result.stdout}${result.stderr}`).not.toContain("Not a directory");
		} finally {
			await removeFixtureDirectory(projectDir);
		}
	}, 60_000);

	it("lists all commands and major flags", () => {
		const result = runCli(["commands"]);

		expect(result.status).toBe(0);
		expect(result.stdout).toContain("Commands");
		expect(result.stdout).toContain("Guide");
		expect(result.stdout).toContain("[directory] means a repo or path to scan");
		expect(result.stdout).toContain("Flag guide");
		expect(result.stdout).toContain("aislop [directory]");
		expect(result.stdout).toContain("aislop ci [directory]");
		expect(result.stdout).toContain("aislop agent [directory]");
		expect(result.stdout).toContain("aislop agent plan [directory]");
		expect(result.stdout).toContain("aislop agent providers");
		expect(result.stdout).toContain("aislop agent connect [provider]");
		expect(result.stdout).toContain("aislop agent switch [provider]");
		expect(result.stdout).toContain("aislop agent sessions [directory]");
		expect(result.stdout).toContain("aislop agent show [session]");
		expect(result.stdout).toContain("aislop agent apply [session]");
		expect(result.stdout).toContain("aislop agent watch [session]");
		expect(result.stdout).toContain("aislop agent monitor [directory]");
		expect(result.stdout).toContain("aislop agent monitor list [directory]");
		expect(result.stdout).toContain("aislop agent monitor show [monitor]");
		expect(result.stdout).toContain("aislop agent monitor stop [monitor]");
		expect(result.stdout).toContain("aislop agent stop [session]");
		expect(result.stdout).toContain("-d, --verbose");
		expect(result.stdout).toContain("-f, --force");
		expect(result.stdout).toContain("-p, --prompt");
		expect(result.stdout).toContain("--base <ref>");
		expect(result.stdout).toContain("--safe");
		expect(result.stdout).toContain("--deep-agents");
		expect(result.stdout).toContain("--crush");
		expect(result.stdout).toContain("aislop hooks");
		expect(result.stdout).toContain("aislop hook");
		expect(result.stdout).toContain("aislop hook uninstall");
		expect(result.stdout).toContain("aislop hook baseline");
		expect(result.stdout).toContain("aislop install [agents...]");
		expect(result.stdout).toContain("aislop uninstall [agents...]");
		expect(result.stdout).toContain("--agent <names>");
		expect(result.stdout).toContain("--quality-gate");
		expect(result.stdout).toContain("--copilot");
		expect(result.stdout).toContain("aislop baseline write [directory]");
		expect(result.stdout).toContain("aislop baseline prune [directory]");
		expect(result.stdout).toContain("aislop badge [directory]");
		expect(result.stdout).toContain("aislop trends [directory]");
		expect(result.stdout).toContain("--owner <owner>");
		expect(result.stdout).toContain("--provider <provider>");
		expect(result.stdout).toContain("--target-score <score>");
		expect(result.stdout).toContain("--max-turns <n>");
		expect(result.stdout).toContain("--limit <n>");
		expect(result.stdout).toContain("--dry-run");
		expect(result.stdout).toContain("--no-fix");
		expect(result.stdout).toContain("--background");
		expect(result.stdout).toContain("aislop <command> --help");
		expect(result.stdout).not.toContain("--all");
	});

	it.for(
		PUBLIC_HELP_COMMANDS.map((commandArguments) => {
			const commandLabel = `aislop ${commandArguments.join(" ")}`;
			return {
				commandArguments,
				commandLabel,
				expectedSubstrings: CORE_HELP_EXPECTATIONS[commandLabel] ?? [],
			};
		}),
	)(
		"$commandLabel renders help without argument-routing errors",
		({ commandArguments, commandLabel, expectedSubstrings }) => {
			const result = runCli(commandArguments);
			expect(result.status, commandLabel).toBe(0);
			if (commandArguments.length === 1 && commandArguments[0] === "--help") {
				expect(result.stdout, commandLabel).toContain("Usage");
			} else {
				expect(result.stdout, commandLabel).toContain("Usage:");
			}
			for (const expectedSubstring of expectedSubstrings) {
				expect(result.stdout, commandLabel).toContain(expectedSubstring);
			}
			expect(result.stderr, commandLabel).not.toContain("too many arguments");
			expect(result.stderr, commandLabel).not.toContain("unknown command");
		},
	);

	it("renders scan scope as an aligned display row", () => {
		const { root, changedFileCount } = makeGitProjectWithChanges();
		const result = runCli(["scan", "--changes"], root);
		const output = `${result.stdout}${result.stderr}`;

		expect(result.status, output).toBe(0);
		expect(result.stdout).toMatch(new RegExp(`Scope\\s+${changedFileCount} changed file\\(s\\)`));
		expect(result.stdout).not.toContain("Scope:");
	});

	it("exposes local agent provider status and repair session help", () => {
		const help = runCli(["agent", "--help"]);
		// Run in an isolated dir so a developer's local provider preference
		// (.aislop/agent/provider.json, written by `aislop agent use`) can't make
		// this assert the wrong default.
		const providers = runCli(["agent", "providers"], makeProject());
		const connect = runCli(["agent", "connect", "codex", "--dry-run"], makeProject());

		expect(help.status).toBe(0);
		expect(help.stdout).toContain("Run a local AI slop repair session");
		expect(help.stdout).toContain("--provider <provider>");
		expect(help.stdout).toContain("--apply");
		expect(help.stdout).toContain("--background");
		expect(help.stdout).toContain("--commit");
		expect(help.stdout).toContain("--pr");
		expect(help.stdout).toContain("--commit-message <message>");
		expect(help.stdout).toContain("--no-keep-worktree");
		expect(help.stdout).toContain("plan");
		expect(help.stdout).toContain("monitor");
		expect(help.stdout).toContain("sessions");
		expect(help.stdout).toContain("show");
		expect(help.stdout).toContain("apply");
		expect(help.stdout).toContain("watch");
		expect(help.stdout).toContain("stop");
		expect(help.stdout).toContain("use");

		expect(providers.status).toBe(0);
		expect(providers.stdout).toContain("Agent providers");
		expect(providers.stdout).toContain("Default");
		expect(providers.stdout).toMatch(/Provider\s+auto/);
		expect(providers.stdout).toContain("Codex");
		expect(providers.stdout).toContain("Claude Code");
		expect(providers.stdout).toContain("OpenCode");
		expect(providers.stdout).toContain("aislop agent connect codex");
		expect(providers.stdout).toContain("aislop agent use <provider|auto>");

		expect(connect.status).toBe(0);
		expect(connect.stdout).toContain("Agent connect");
		expect(connect.stdout).toContain("Plan");
		expect(connect.stdout).toMatch(/Provider\s+Codex/);
		expect(connect.stdout).toMatch(/Command\s+codex login/);
	}, 60_000);

	it("exposes a local default-provider switch without provider keys", () => {
		const result = runCli(["agent", "use", "codex", "--dry-run"], makeGitProject());

		expect(result.status).toBe(0);
		expect(result.stdout).toContain("Agent provider");
		expect(result.stdout).toContain("Dry run");
		expect(result.stdout).toMatch(/Provider\s+Codex \(codex\)/);
		expect(result.stdout).toContain(".aislop/agent/provider.json");
	});

	it("exposes local monitor mode for continuous scan cycles", () => {
		const result = runCli(["agent", "monitor", "--help"]);

		expect(result.status).toBe(0);
		expect(result.stdout).toContain("Watch local git changes");
		expect(result.stdout).toContain("--repair");
		expect(result.stdout).toContain("--background");
		expect(result.stdout).toContain("--interval <ms>");
		expect(result.stdout).toContain("--debounce <ms>");
		expect(result.stdout).toContain("--once");
		expect(result.stdout).toContain("--in-place");
		expect(result.stdout).toContain("list");
		expect(result.stdout).toContain("show");
		expect(result.stdout).toContain("stop");

		const list = runCli(["agent", "monitor", "list", "--help"]);
		const stop = runCli(["agent", "monitor", "stop", "--help"]);

		expect(list.status).toBe(0);
		expect(list.stdout).toContain("List local background agent monitors");
		expect(list.stdout).toContain("--limit <n>");
		expect(stop.status).toBe(0);
		expect(stop.stdout).toContain("Stop a running background agent monitor");
		expect(stop.stdout).toContain("--force");
	}, 60_000);

	it("exposes apply-later help for reviewed isolated worktree sessions", () => {
		const result = runCli(["agent", "apply", "--help"]);

		expect(result.status).toBe(0);
		expect(result.stdout).toContain("Apply a reviewed isolated worktree session");
		expect(result.stdout).toContain("--root <directory>");
		expect(result.stdout).toContain("--dry-run");
		expect(result.stdout).toContain("-y, --yes");
	});

	it("routes hooks as an alias for the hook command", () => {
		const result = runCli(["hooks", "--help"]);

		expect(result.status).toBe(0);
		expect(result.stdout).toContain("Usage: aislop hook");
		expect(result.stdout).toContain("install");
		expect(result.stdout).toContain("status");
		expect(result.stdout).not.toContain("Internal:");
		expect(result.stdout).not.toContain("claude [options]");
	});

	it("supports the natural install hooks command form", () => {
		const result = runCli(["install", "hooks", "--help"]);

		expect(result.status).toBe(0);
		expect(result.stdout).toContain("Usage: aislop install [options] [agents...]");
		expect(result.stdout).toContain("Install coding-agent hooks");
		expect(result.stdout).toContain("--claude");
		expect(result.stdout).not.toContain("[target]");
	});

	it("has an explicit update command instead of falling through to scan/menu handling", () => {
		const result = runCli(["update", "--help"]);

		expect(result.status).toBe(0);
		expect(result.stdout).toContain("Check npm for the latest aislop version");
		expect(result.stdout).toContain("upgrade");
	});

	it("exposes searchable rules mode", () => {
		const result = runCli(["rules", "--help"]);

		expect(result.status).toBe(0);
		expect(result.stdout).toContain("Explain rules, severity, and fix mode");
		expect(result.stdout).toContain("--search");
	});

	it("supports install hooks and install <agent> as equivalent dry-run aliases", () => {
		const fromHooks = runCli(["install", "hooks", "--claude", "--dry-run"], makeProject());
		const fromAgent = runCli(["install", "claude", "--dry-run"], makeProject());

		expect(fromHooks.status).toBe(0);
		expect(fromAgent.status).toBe(0);
		expect(fromHooks.stdout).toContain("Hook install");
		expect(fromAgent.stdout).toContain("Hook install");
		expect(fromHooks.stdout).toContain("dry-run");
		expect(fromAgent.stdout).toContain("dry-run");
		expect(fromHooks.stdout).toContain("claude");
		expect(fromAgent.stdout).toContain("claude");
		expect(fromHooks.stdout).toMatch(/Status\s+planned|Status\s+up to date/);
		expect(fromAgent.stdout).toMatch(/Status\s+planned|Status\s+up to date/);
		expect(fromHooks.stdout).not.toMatch(/claude\s+planned|claude\s+up to date/);
		expect(fromAgent.stdout).not.toMatch(/claude\s+planned|claude\s+up to date/);
		expect(fromHooks.stdout).not.toContain("claude:");
		expect(fromAgent.stdout).not.toContain("claude:");
	}, 60_000);
});
