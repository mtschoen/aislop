import { strict as assert } from "node:assert";
import fs from "node:fs";
import { posix as path } from "node:path";
import vm from "node:vm";
import { describe, expect, it } from "vitest";
import { parse as parseYaml } from "yaml";

const projectRoot = "tests/fixtures/dotnet/sample-project";
const assetsPath = `${projectRoot}/obj/project.assets.json`;
const tools = ["jb inspectcode", "roslynator"] as const;
const expectedFindings = [
	{ engine: "lint", filePath: "Bad.cs", rule: "dotnet/AsyncFixer03" },
	{ engine: "lint", filePath: "Bad.cs", rule: "dotnet/IDISP001" },
];
const [expectedFinding, bundledFinding] = expectedFindings;
const skippedAdvisory = { engine: "lint", rule: "dotnet/projects-skipped" };
const sentinel = { ...expectedFinding, rule: "jb/UnusedVariable", line: 22, severity: "warning" };
const otherFinding = { ...sentinel, rule: "jb/RedundantAssignment" };
const diagnostics = [...expectedFindings, sentinel, otherFinding, otherFinding];
const cacheHome = "/fake/tmp/jb-parity";

type ReportOptions = {
	diagnostics?: unknown;
	engines?: Record<string, unknown>;
	executions?: unknown;
	lint?: Record<string, unknown>;
	schemaVersion?: unknown;
};

type ResultOptions = {
	error?: Error;
	report?: unknown;
	signal?: string | null;
	status?: number | null;
	stderr?: string;
	stdout?: string;
};

type HarnessOptions = {
	assetsAfterRestore?: boolean;
	assetsInitiallyPresent?: boolean;
	build?: ResultOptions;
	negative?: ResultOptions;
	positive?: ResultOptions;
	restore?: ResultOptions;
	warm?: ResultOptions;
	warmKey?: string;
};

const execution = (tool: string, overrides: Record<string, unknown> = {}) => ({
	tool,
	status: "ran",
	targets: ["Sample.csproj"],
	analyzedProjects: ["Sample.csproj"],
	excludedProjects: [],
	...overrides,
});

const healthyExecutions = () => tools.map((tool) => execution(tool));

const report = (options: ReportOptions = {}) => ({
	schemaVersion: options.schemaVersion === undefined ? "2" : options.schemaVersion,
	engines: {
		lint: {
			skipped: false,
			executions: options.executions === undefined ? healthyExecutions() : options.executions,
			...options.lint,
		},
		...options.engines,
	},
	diagnostics: options.diagnostics === undefined ? diagnostics : options.diagnostics,
});

const unrestoredReport = (options: ReportOptions = {}) =>
	report({
		...options,
		executions:
			options.executions === undefined
				? tools.map((tool) =>
						execution(tool, {
							status: "not-selected",
							analyzedProjects: [],
							reason: "no restore evidence",
						}),
					)
				: options.executions,
		lint: { failed: true, ...options.lint },
		diagnostics: options.diagnostics === undefined ? [skippedAdvisory] : options.diagnostics,
	});

const embeddedProgram = () => {
	const workflow = parseYaml(fs.readFileSync(".gitea/workflows/ci.yml", "utf8"));
	const step = workflow.jobs["dotnet-lint"].steps.find((entry: { run?: string }) =>
		entry.run?.includes("node --input-type=commonjs <<'NODE'"),
	);
	expect(step, "the integration job embeds its CommonJS acceptance program").toBeDefined();
	const match = step.run.match(/node --input-type=commonjs <<'NODE'\n([\s\S]*?)\nNODE\s*$/);
	expect(match, "the heredoc is extractable without copying the acceptance logic").not.toBeNull();
	return match[1] as string;
};

const processResult = (options: ResultOptions, defaultReport: unknown, defaultStatus: number) => ({
	stdout:
		options.stdout ?? JSON.stringify(options.report === undefined ? defaultReport : options.report),
	stderr: options.stderr ?? "",
	status: options.status === undefined ? defaultStatus : options.status,
	signal: options.signal ?? null,
	error: options.error,
});

const executeWorkflow = (program: string, options: HarnessOptions = {}) => {
	let assetsPresent = options.assetsInitiallyPresent ?? false;
	const events: string[] = [];
	let key = "";
	let stdout = "";
	let stderr = "";
	const scanCommand = `/fake/node dist/cli.js scan ${projectRoot} --json`;
	const requireFake = (identifier: string) => {
		if (identifier === "node:assert/strict") return assert;
		if (identifier === "node:os") return { tmpdir: () => "/fake/tmp" };
		if (identifier === "node:path") return path;
		if (identifier === "node:fs") {
			return {
				mkdtempSync: () => cacheHome,
				readdirSync: (directory: string) =>
					directory === cacheHome
						? [key].filter(Boolean).map((name) => ({ name, isDirectory: () => true }))
						: ["cache-data"],
				rmSync: (directory: string) => expect(directory).toBe(cacheHome),
				existsSync: (filePath: string) => {
					expect(filePath).toBe(assetsPath);
					events.push(`assets:${assetsPresent}`);
					return assetsPresent;
				},
			};
		}
		if (identifier === "node:child_process") {
			return {
				spawnSync: (
					command: string,
					arguments_: string[],
					{ env }: { env?: NodeJS.ProcessEnv },
				) => {
					const invocation = `${command} ${arguments_.join(" ")}`;
					if (invocation === scanCommand) {
						events.push(`scan:${assetsPresent ? "restored" : "unrestored"}`);
						expect(env?.AISLOP_JB_CACHES_HOME).toBe(assetsPresent ? cacheHome : undefined);
						expect(env?.AISLOP_JB_CACHE_EPOCH).toBeUndefined();
						if (!assetsPresent) return processResult(options.negative ?? {}, unrestoredReport(), 1);
						const phase = key ? "warm" : "positive";
						key = key ? (options.warmKey ?? key) : "kept-key";
						return processResult(options[phase] ?? {}, report(), 1);
					}
					if (command === "dotnet" && arguments_[0] === "restore") {
						events.push(invocation);
						const result = processResult(options.restore ?? {}, {}, 0);
						if (result.status === 0 && !result.error && !result.signal) {
							assetsPresent = options.assetsAfterRestore ?? true;
						}
						return result;
					}
					if (command === "dotnet" && arguments_[0] === "build") {
						events.push(invocation);
						return processResult(options.build ?? {}, {}, 0);
					}
					throw new Error(`unexpected subprocess: ${invocation}`);
				},
			};
		}
		throw new Error(`unexpected import: ${identifier}`);
	};
	const processFake = {
		execPath: "/fake/node",
		env: { AISLOP_JB_CACHES_HOME: "/fake/shared", AISLOP_JB_CACHE_EPOCH: "stale" },
		stdout: {
			write: (chunk: unknown) => {
				stdout += String(chunk);
				return true;
			},
		},
		stderr: {
			write: (chunk: unknown) => {
				stderr += String(chunk);
				return true;
			},
		},
	};
	const consoleFake = {
		log: (message: unknown) => {
			stdout += `${String(message)}\n`;
		},
		error: (message: unknown) => {
			stderr += `${String(message)}\n`;
		},
	};
	vm.runInNewContext(program, {
		console: consoleFake,
		process: processFake,
		require: requireFake,
	});
	return { events, stdout, stderr };
};

const expectWorkflowFailure = (options: HarnessOptions, expected?: RegExp) => {
	const program = embeddedProgram();
	expect(() => executeWorkflow(program, options)).toThrow(expected);
};

describe("Gitea C# lint integration gate", () => {
	it("checks the jb version alongside the other baked tools", () => {
		const workflow = parseYaml(fs.readFileSync(".gitea/workflows/ci.yml", "utf8"));
		const step = workflow.jobs["dotnet-lint"].steps.find((entry: { run?: string }) =>
			entry.run?.includes("dotnet --version"),
		);
		expect(step.run).toContain("roslynator --version");
		expect(step.run).toContain("jb inspectcode --version");
	});

	it.each([0, 1])("checks cold/warm jb parity with scan exit %s (issue 339)", (status) => {
		const result = executeWorkflow(embeddedProgram(), {
			positive: { status },
			warm: { status, report: report({ diagnostics: diagnostics.toReversed() }) },
		});
		expect(result.events).toEqual([
			"assets:false",
			"scan:unrestored",
			`dotnet restore ${projectRoot}/Sample.csproj --locked-mode`,
			`dotnet build ${projectRoot}/Sample.csproj --no-restore`,
			"assets:true",
			"scan:restored",
			"scan:restored",
		]);
		expect(result.stdout).toContain("pre-restore");
		expect(result.stdout).toContain("post-build");
	});

	const noJb = { report: report({ diagnostics: expectedFindings }) };
	const changedFinding = report({
		diagnostics: [...expectedFindings, sentinel, otherFinding, { ...otherFinding, line: 23 }],
	});
	const changedCoverage = report({
		executions: [
			execution("jb inspectcode", { excludedProjects: ["Other.csproj"] }),
			execution("roslynator"),
		],
	});
	it.each<[string, HarnessOptions, RegExp]>([
		["equal counts but different tuple", { warm: { report: changedFinding } }, /findings differ/],
		["two empty jb sets", { positive: noJb, warm: noJb }, /missing jb\/UnusedVariable/],
		["warm fallback", { warm: { stderr: "scanning with private caches" } }, /warm.*cache/],
		["warm cold retry", { warm: { stderr: "rerunning once cold" } }, /warm.*cache/],
		["missing kept key", { warmKey: "" }, /populated.*key/],
		["changed kept key", { warmKey: "new-key" }, /cache key changed/],
		["changed coverage", { warm: { report: changedCoverage } }, /coverage differs/],
	])("rejects parity with %s (issue 339)", (_name, options, message) => {
		expectWorkflowFailure(options, message);
	});

	it.each([
		{ name: "issue 182 advisory-only findings", value: report({ diagnostics: [skippedAdvisory] }) },
		{ name: "missing execution", value: report({ executions: [execution("roslynator")] }) },
		{
			name: "duplicate execution",
			value: report({ executions: [execution("jb inspectcode"), ...healthyExecutions()] }),
		},
		{
			name: "failed jb execution",
			value: report({
				executions: [execution("jb inspectcode", { status: "failed" }), execution("roslynator")],
			}),
		},
		{
			name: "not-selected roslynator execution",
			value: report({
				executions: [
					execution("jb inspectcode"),
					execution("roslynator", { status: "not-selected" }),
				],
			}),
		},
		{
			name: "wrong analyzed project",
			value: report({
				executions: [
					execution("jb inspectcode", { analyzedProjects: ["Other.csproj"] }),
					execution("roslynator"),
				],
			}),
		},
		{
			name: "empty analyzed projects",
			value: report({
				executions: [
					execution("jb inspectcode", { analyzedProjects: [] }),
					execution("roslynator"),
				],
			}),
		},
		{
			name: "missing target",
			value: report({
				executions: [execution("jb inspectcode", { targets: [] }), execution("roslynator")],
			}),
		},
		{
			name: "excluded fixture",
			value: report({
				executions: [
					execution("jb inspectcode", { excludedProjects: ["Sample.csproj"] }),
					execution("roslynator"),
				],
			}),
		},
		{ name: "missing executions", value: report({ lint: { executions: undefined } }) },
		{ name: "missing diagnostics", value: report({ diagnostics: null }) },
		{ name: "wrong schema", value: report({ schemaVersion: "1" }) },
		{ name: "skipped lint", value: report({ lint: { skipped: true } }) },
		{ name: "failed engine", value: report({ lint: { failed: true } }) },
		{ name: "engine failures", value: report({ engines: { format: { failures: ["failed"] } } }) },
		{ name: "missing tools", value: report({ lint: { missingTools: ["jb"] } }) },
		{
			name: "missing project-referenced analyzer finding",
			value: report({ diagnostics: [bundledFinding] }),
		},
		{
			name: "missing bundled analyzer finding",
			value: report({ diagnostics: [expectedFinding] }),
		},
	])("rejects a positive report with $name", ({ value }) => {
		expectWorkflowFailure({ positive: { report: value } });
	});

	it.each([
		{ name: "unexpectedly valid report", options: { report: report() } },
		{ name: "zero scan status", options: { status: 0 } },
		{
			name: "lint did not fail",
			options: { report: unrestoredReport({ lint: { failed: false } }) },
		},
		{
			name: "analyzer ran",
			options: { report: unrestoredReport({ executions: healthyExecutions() }) },
		},
		{
			name: "analyzed project",
			options: {
				report: unrestoredReport({
					executions: [
						execution("jb inspectcode", { status: "not-selected" }),
						execution("roslynator", { status: "not-selected" }),
					],
				}),
			},
		},
		{ name: "missing advisory", options: { report: unrestoredReport({ diagnostics: [] }) } },
		{ name: "malformed JSON", options: { stdout: "{" } },
		{ name: "empty JSON", options: { stdout: "" } },
		{ name: "unexpected exit", options: { status: 2 } },
		{ name: "spawn error", options: { error: new Error("spawn failed") } },
		{ name: "signal", options: { status: null, signal: "SIGTERM" } },
	])("rejects a negative control with $name", ({ options }) => {
		expectWorkflowFailure({ negative: options });
	});

	it.each([
		{ name: "malformed JSON", options: { stdout: "{" } },
		{ name: "empty JSON", options: { stdout: "" } },
		{ name: "unexpected exit", options: { status: 2 } },
		{ name: "spawn error", options: { error: new Error("spawn failed") } },
		{ name: "signal", options: { status: null, signal: "SIGTERM" } },
	])("rejects a positive scan with $name", ({ options }) => {
		expectWorkflowFailure({ positive: options });
	});

	it.each(["restore", "build"] as const)("stops when dotnet %s fails", (phase) => {
		expectWorkflowFailure({ [phase]: { status: 2 } });
	});

	it("rejects restore assets that already exist", () => {
		expectWorkflowFailure({ assetsInitiallyPresent: true }, /absent/);
	});

	it("rejects a restore that leaves no assets file", () => {
		expectWorkflowFailure({ assetsAfterRestore: false }, /assets/);
	});
});

type GitMockResult = {
	error?: Error;
	signal?: string | null;
	status?: number | null;
	stdout?: string;
};

type ClassifierHarnessOptions = {
	baseSha?: string;
	diff?: GitMockResult;
	headSha?: string;
	mergeBase?: GitMockResult;
	outputFile?: string;
	revParseHead?: GitMockResult;
};

const baseSha = "1111111111111111111111111111111111111111";
const headSha = "2222222222222222222222222222222222222222";
const mergeBaseSha = "3333333333333333333333333333333333333333";

const classifierProgram = () => {
	const workflow = parseYaml(fs.readFileSync(".gitea/workflows/ci.yml", "utf8"));
	const step = workflow.jobs.check.steps.find(
		(entry: { id?: string }) => entry.id === "dotnet_scope",
	);
	expect(step, "check job defines the dotnet_scope classifier step").toBeDefined();
	const match = step.run.match(/node --input-type=commonjs <<'NODE'\n([\s\S]*?)\nNODE\s*$/);
	expect(match, "the classifier heredoc is extractable").not.toBeNull();
	return match[1] as string;
};

const runClassifier = (options: ClassifierHarnessOptions = {}) => {
	const program = classifierProgram();
	const commands: string[][] = [];
	let outputContent = "";
	let stdout = "";
	const resolvedBase = options.baseSha === undefined ? baseSha : options.baseSha;
	const resolvedHead = options.headSha === undefined ? headSha : options.headSha;
	const resolvedOutput =
		options.outputFile === undefined ? "/fake/github-output" : options.outputFile;

	const gitResult = (override: GitMockResult | undefined, defaultStdout: string) => ({
		error: override?.error,
		signal: override?.signal ?? null,
		status: override?.status === undefined ? 0 : override.status,
		stdout: override?.stdout === undefined ? defaultStdout : override.stdout,
	});

	const requireFake = (identifier: string) => {
		if (identifier === "node:fs") {
			return {
				appendFileSync: (filePath: string, data: string) => {
					expect(filePath).toBe(resolvedOutput);
					outputContent += data;
				},
			};
		}
		if (identifier === "node:child_process") {
			return {
				spawnSync: (command: string, arguments_: string[]) => {
					expect(command).toBe("git");
					commands.push(arguments_);
					if (arguments_[0] === "rev-parse") {
						return gitResult(options.revParseHead, `${resolvedHead}\n`);
					}
					if (arguments_[0] === "merge-base") {
						return gitResult(options.mergeBase, `${mergeBaseSha}\n`);
					}
					if (arguments_[0] === "diff") {
						return gitResult(options.diff, "");
					}
					throw new Error(`unexpected git invocation: ${arguments_.join(" ")}`);
				},
			};
		}
		throw new Error(`unexpected import: ${identifier}`);
	};

	vm.runInNewContext(program, {
		console: {
			log: (message: unknown) => {
				stdout += `${String(message)}\n`;
			},
		},
		process: {
			env: {
				BASE_SHA: resolvedBase,
				HEAD_SHA: resolvedHead,
				GITHUB_OUTPUT: resolvedOutput,
			},
		},
		require: requireFake,
	});

	return { commands, outputContent, stdout };
};

describe("Gitea C# lint PR scope classifier and guard (issue 222)", () => {
	it("wires check as producer and guards dotnet-lint only for proven unrelated PRs", () => {
		const workflow = parseYaml(fs.readFileSync(".gitea/workflows/ci.yml", "utf8"));
		const checkJob = workflow.jobs.check;
		const dotnetJob = workflow.jobs["dotnet-lint"];
		const qualityGateJob = workflow.jobs["quality-gate"];

		expect(checkJob.outputs).toEqual({
			dotnet_lint_scope: "${{ steps.dotnet_scope.outputs.scope }}",
		});

		const gateIndex = checkJob.steps.findIndex(
			(step: { name?: string }) => step.name === "Require core and active satellites to pass",
		);
		const checkoutIndex = checkJob.steps.findIndex(
			(step: { id?: string }) => step.id === "checkout_pr",
		);
		const scopeIndex = checkJob.steps.findIndex(
			(step: { id?: string }) => step.id === "dotnet_scope",
		);
		expect(gateIndex).toBeGreaterThanOrEqual(0);
		expect(checkoutIndex).toBeGreaterThan(gateIndex);
		expect(scopeIndex).toBeGreaterThan(checkoutIndex);

		const checkoutStep = checkJob.steps[checkoutIndex];
		expect(checkoutStep.if).toBe("github.event_name == 'pull_request'");
		expect(checkoutStep["continue-on-error"]).toBe(true);
		expect(checkoutStep.uses).toBe("actions/checkout@v4");
		expect(checkoutStep.with).toEqual({
			ref: "${{ github.event.pull_request.head.sha }}",
			"fetch-depth": 0,
			"persist-credentials": false,
		});

		const scopeStep = checkJob.steps[scopeIndex];
		expect(scopeStep.if).toBe(
			"github.event_name == 'pull_request' && steps.checkout_pr.outcome == 'success'",
		);
		expect(scopeStep["continue-on-error"]).toBe(true);
		expect(scopeStep.env).toEqual({
			BASE_SHA: "${{ github.event.pull_request.base.sha }}",
			HEAD_SHA: "${{ github.event.pull_request.head.sha }}",
		});

		// dotnet-lint must still require check to succeed (no always() bypass),
		// respect LINUX_CI != 'off', and skip only on non-merge-train pull_request
		// events with scope == 'unrelated'.
		expect(dotnetJob.needs).toBe("check");
		expect(dotnetJob.if).toBe(
			"${{ vars.LINUX_CI != 'off' && !(github.event_name == 'pull_request' && !startsWith(github.ref, 'refs/heads/pr-crew/merge-train/') && !startsWith(github.head_ref, 'pr-crew/merge-train/') && needs.check.outputs.dotnet_lint_scope == 'unrelated') }}",
		);
		expect(dotnetJob.if).not.toContain("always()");
		expect(qualityGateJob.needs).toBe("check");
		expect(qualityGateJob.if).toBe("vars.LINUX_CI != 'off'");
	});

	it.each([
		{ name: "docs-only change", paths: ["docs/rules.md", "docs/ci.md"] },
		{ name: "top-level markdown", paths: ["README.md", "CHANGELOG.md"] },
		{
			name: "known unrelated surfaces",
			paths: ["action/index.js", "assets/logo.svg", "editors/vscode/README.md", "AGENTS.md"],
		},
	])("publishes unrelated output for $name", ({ paths }) => {
		const result = runClassifier({ diff: { stdout: `${paths.join("\0")}\0` } });
		expect(result.outputContent).toBe("scope=unrelated\n");
		expect(result.commands).toEqual([
			["rev-parse", "--verify", "HEAD"],
			["merge-base", baseSha, headSha],
			["diff", "--name-only", "-z", "--no-renames", mergeBaseSha, headSha],
		]);
		expect(result.stdout).not.toContain("::");
	});

	it.each([
		{ name: "dotnet engine source", paths: ["src/engines/dotnet-lint.ts"] },
		{ name: "formatter engine source", paths: ["src/engines/format/csharp.ts"] },
		{ name: "bundled JB settings", paths: ["tools/jb/aislop.DotSettings"] },
		{ name: "dotnet fixture", paths: ["tests/fixtures/dotnet/sample-project/Bad.cs"] },
		{ name: ".NET SDK pin", paths: ["global.json"] },
		{ name: "package manifest", paths: ["package.json"] },
		{ name: "lockfile", paths: ["pnpm-lock.yaml"] },
		{ name: "Gitea workflow", paths: [".gitea/workflows/ci.yml"] },
		{ name: "GitHub workflow", paths: [".github/workflows/ci.yml"] },
		{ name: "C# example config", paths: ["examples/csharp.yml"] },
		{ name: "CI helper", paths: ["ci/baked-toolchain.sh"] },
		{ name: "shared CLI source", paths: ["src/cli.ts"] },
		{ name: "other test file (no catch-all)", paths: ["tests/scoring.test.ts"] },
		{ name: "mixed unrelated and relevant", paths: ["docs/ci.md", "src/engines/dotnet.ts"] },
		{ name: "mixed unrelated and unknown", paths: ["README.md", "new-unclassified-file.txt"] },
		{
			name: "move from relevant path to docs (both sides reported)",
			paths: ["src/engines/dotnet-lint.ts", "docs/moved.md"],
		},
		{
			name: "deletion of relevant fixture path",
			paths: ["tests/fixtures/dotnet/format-style-project/Seeded.cs"],
		},
		{ name: "path traversal segment", paths: ["docs/../src/cli.ts"] },
	])("keeps dotnet-lint running for $name", ({ paths }) => {
		const result = runClassifier({ diff: { stdout: `${paths.join("\0")}\0` } });
		expect(result.outputContent).toBe("");
		expect(result.stdout).not.toContain("::");
	});

	it.each([
		{ name: "missing base SHA", options: { baseSha: "" } },
		{ name: "invalid head SHA", options: { headSha: "not-a-sha" } },
		{ name: "missing GITHUB_OUTPUT", options: { outputFile: "" } },
		{ name: "checkout HEAD mismatch", options: { revParseHead: { stdout: `${baseSha}\n` } } },
		{ name: "git rev-parse failure", options: { revParseHead: { status: 128 } } },
		{ name: "git merge-base failure", options: { mergeBase: { status: 1 } } },
		{
			name: "git diff failure with partial unrelated output",
			options: { diff: { status: 128, stdout: "docs/ci.md\0" } },
		},
		{
			name: "git diff spawn error",
			options: { diff: { error: new Error("git missing"), stdout: "docs/ci.md\0" } },
		},
		{
			name: "git diff terminated by signal",
			options: { diff: { status: null, signal: "SIGTERM", stdout: "docs/ci.md\0" } },
		},
		{ name: "zero changed paths", options: { diff: { stdout: "" } } },
		{ name: "malformed diff missing trailing NUL", options: { diff: { stdout: "docs/ci.md" } } },
	])("fails open (keeps dotnet-lint) on $name", ({ options }) => {
		const result = runClassifier(options);
		expect(result.outputContent).toBe("");
	});
});
