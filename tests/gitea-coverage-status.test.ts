import { execFile, spawnSync } from "node:child_process";
import fs from "node:fs";
import http from "node:http";
import type { AddressInfo } from "node:net";
import os from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import { describe, expect, it } from "vitest";
import { parse as parseYaml } from "yaml";
import vitestConfiguration from "../vitest.config.js";
import { removeFixtureDirectory } from "./helpers/remove-fixture-directory.js";

const executeFile = promisify(execFile);

const captureStatusPost = async (
	reportPath: string,
	reportArguments: string[] = ["--cobertura", reportPath],
): Promise<{ body: Record<string, string>; stderr: string; stdout: string }> => {
	let resolveBody: ((body: Record<string, string>) => void) | undefined;
	const receivedBody = new Promise<Record<string, string>>((resolve) => {
		resolveBody = resolve;
	});
	const server = http.createServer((request, response) => {
		let requestBody = "";
		request.setEncoding("utf8");
		request.on("data", (chunk) => {
			requestBody += chunk;
		});
		request.on("end", () => {
			resolveBody?.(JSON.parse(requestBody));
			response.writeHead(201).end();
		});
	});
	await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
	const { port } = server.address() as AddressInfo;

	try {
		const { stderr, stdout } = await executeFile(
			"python3",
			["ci/post-coverage-status.py", ...reportArguments],
			{
				env: {
					...process.env,
					GITHUB_SERVER_URL: `http://127.0.0.1:${port}`,
					GITHUB_REPOSITORY: "schoen/aislop",
					GITHUB_SHA: "abc123",
					GITHUB_RUN_ID: "42",
					GITHUB_TOKEN: "test-token",
				},
			},
		);
		return { body: await receivedBody, stderr, stdout };
	} finally {
		await new Promise<void>((resolve, reject) =>
			server.close((error) => (error ? reject(error) : resolve())),
		);
	}
};

describe("Gitea coverage status", () => {
	it("uses the persistent pnpm volume without competing archive restores (issue 188)", () => {
		const workflow = parseYaml(fs.readFileSync(".gitea/workflows/ci.yml", "utf8"));
		for (const jobName of ["test-ubuntu", "quality-gate", "dotnet-lint"]) {
			const steps = workflow.jobs[jobName].steps;
			const setupSteps = steps.filter((step: { uses?: string }) =>
				step.uses?.startsWith("actions/setup-node@"),
			);
			expect(setupSteps, jobName).toHaveLength(1);
			for (const step of setupSteps) {
				expect(step.with, jobName).not.toHaveProperty("cache");
				expect(step.with["package-manager-cache"], jobName).toBe(false);
			}
			expect(steps, jobName).toContainEqual({
				name: "Install dependencies",
				run: "pnpm install --prefer-offline --frozen-lockfile",
			});
		}
		expect(workflow.jobs["test-ubuntu"].strategy.matrix["node-version"]).toEqual(["22.23.3", 24]);
	});

	it("runs coverage and always posts its status only on the Node 22 leg", () => {
		const workflow = parseYaml(fs.readFileSync(".gitea/workflows/ci.yml", "utf8"));
		expect(workflow.jobs).not.toHaveProperty("coverage");
		const ubuntuJob = workflow.jobs["test-ubuntu"];
		expect(workflow.permissions).toEqual({ contents: "read" });
		expect(ubuntuJob.permissions).toEqual({ contents: "write" });
		expect(ubuntuJob.steps.slice(-5, -2)).toEqual([
			{
				name: "Test",
				if: "matrix.node-version != '22.23.3'",
				run: "pnpm vitest run --testTimeout=${{ env.VITEST_TEST_TIMEOUT_MS }} ${{ github.event_name == 'pull_request' && '--exclude=tests/cli-ergonomics.test.ts' || '' }} ${{ steps.timing_start.outcome == 'success' && '--reporter=default --reporter=github-actions --reporter=junit --outputFile=TestResults/junit-vitest.xml' || '' }}",
			},
			{
				name: "Measure coverage",
				if: "matrix.node-version == '22.23.3'",
				run: "pnpm test:coverage --testTimeout=${{ env.VITEST_TEST_TIMEOUT_MS }} ${{ github.event_name == 'pull_request' && '--exclude=tests/cli-ergonomics.test.ts' || '' }} ${{ steps.timing_start.outcome == 'success' && '--reporter=default --reporter=github-actions --reporter=junit --outputFile=TestResults/junit-vitest.xml' || '' }}",
			},
			{
				name: "Post coverage status",
				if: "${{ always() && matrix.node-version == '22.23.3' }}",
				env: { GITHUB_TOKEN: "${{ github.token }}" },
				run: 'python3 ci/post-coverage-status.py --cobertura "coverage/cobertura-coverage.xml"',
			},
		]);
	});

	it("uploads timing reports for Ubuntu and Windows legs on all events", () => {
		const workflow = parseYaml(fs.readFileSync(".gitea/workflows/ci.yml", "utf8"));
		const ubuntuSteps = workflow.jobs["test-ubuntu"].steps;
		const ubuntuFetch = ubuntuSteps.find((step: { id?: string }) => step.id === "timing_fetch");
		expect(ubuntuFetch).toEqual(
			expect.objectContaining({
				id: "timing_fetch",
				"continue-on-error": true,
				env: { REPORTER_SHA: "${{ vars.TIMING_REPORT_SHA }}" },
			}),
		);
		expect(ubuntuFetch).not.toHaveProperty("if");
		expect(ubuntuSteps).toContainEqual(
			expect.objectContaining({
				id: "timing_start",
				if: "steps.timing_fetch.outcome == 'success'",
				"continue-on-error": true,
			}),
		);
		expect(ubuntuSteps.slice(-2)).toEqual([
			expect.objectContaining({
				id: "timing_report",
				if: "always() && steps.timing_start.outcome == 'success'",
				"continue-on-error": true,
				env: expect.objectContaining({
					JOB_CONTEXT:
						"${{ github.workflow }} / Build & test (ubuntu-latest, node ${{ matrix.node-version }}) (${{ github.event_name }})",
				}),
				run: expect.stringContaining("--artifact-dir TestResults --junit-glob 'junit-vitest.xml'"),
			}),
			expect.objectContaining({
				if: "always() && steps.timing_report.outcome == 'success'",
				"continue-on-error": true,
				uses: "ChristopherHX/gitea-upload-artifact@81f940d004763f986ba3582c007fd842dd5cb0d7",
				with: {
					name: "ci-timings-test-ubuntu-${{ matrix.node-version }}",
					path: "${{ steps.timing_fetch.outputs.directory }}/ci-timings.json",
					"retention-days": 7,
				},
			}),
		]);

		const windowsSteps = workflow.jobs["test-windows"].steps;
		const windowsFetch = windowsSteps.find((step: { id?: string }) => step.id === "timing_fetch");
		expect(windowsFetch).toEqual(
			expect.objectContaining({
				id: "timing_fetch",
				"continue-on-error": true,
				shell: "pwsh",
				env: { REPORTER_SHA: "${{ vars.TIMING_REPORT_SHA }}" },
			}),
		);
		expect(windowsFetch).not.toHaveProperty("if");
		expect(windowsSteps).toContainEqual(
			expect.objectContaining({
				id: "timing_start",
				if: "steps.timing_fetch.outcome == 'success'",
				"continue-on-error": true,
				shell: "pwsh",
			}),
		);
		expect(windowsSteps.slice(-3)).toEqual([
			{
				name: "Test",
				shell: "pwsh",
				run: "pnpm vitest run --testTimeout=${{ env.VITEST_TEST_TIMEOUT_MS }} ${{ github.event_name == 'pull_request' && '--exclude=tests/sync-consumers-*.test.ts --exclude=tests/cli-ergonomics.test.ts' || '' }} ${{ steps.timing_start.outcome == 'success' && '--reporter=default --reporter=github-actions --reporter=junit --outputFile=TestResults/junit-vitest.xml' || '' }}",
			},
			expect.objectContaining({
				id: "timing_report",
				if: "always() && steps.timing_start.outcome == 'success'",
				"continue-on-error": true,
				shell: "pwsh",
				env: expect.objectContaining({
					JOB_CONTEXT:
						"${{ github.workflow }} / Build & test (windows-latest, host node) (${{ github.event_name }})",
				}),
				run: expect.stringContaining("--artifact-dir TestResults --junit-glob junit-vitest.xml"),
			}),
			expect.objectContaining({
				if: "always() && steps.timing_report.outcome == 'success'",
				"continue-on-error": true,
				uses: "ChristopherHX/gitea-upload-artifact@81f940d004763f986ba3582c007fd842dd5cb0d7",
				with: {
					name: "ci-timings-test-windows",
					path: "${{ steps.timing_fetch.outputs.directory }}/ci-timings.json",
					"retention-days": 7,
				},
			}),
		]);
	});

	it("provisions quality gate tools using the repository pins", async () => {
		const workflow = parseYaml(fs.readFileSync(".gitea/workflows/ci.yml", "utf8"));
		const qualityGateJob = workflow.jobs["quality-gate"];
		const toolProvisionStep = qualityGateJob.steps.find(
			(step: { name?: string }) =>
				step.name?.toLowerCase().includes("provision") || step.name?.toLowerCase().includes("ruff"),
		);
		expect(toolProvisionStep).toBeDefined();
		expect(toolProvisionStep.run).not.toContain("install-tools.mjs");
		expect(toolProvisionStep.run).toContain("ruff --version");
		expect(toolProvisionStep.run).toContain("read-tool-pin.mjs ruff");
		expect(toolProvisionStep.run).toContain("read-tool-pin.mjs golangci-lint");
		expect(toolProvisionStep.run).toContain("golangci-lint version");

		const ruffPin = await executeFile(process.execPath, ["scripts/read-tool-pin.mjs", "ruff"]);
		expect(ruffPin.stdout.trim()).toMatch(/^\d+\.\d+\.\d+/);
		const golangciPin = await executeFile(process.execPath, [
			"scripts/read-tool-pin.mjs",
			"golangci-lint",
		]);
		expect(golangciPin.stdout.trim()).toMatch(/^\d+\.\d+\.\d+/);
	});

	it.skipIf(process.platform === "win32").each(
		["PATH", "tool store", "final verification"].flatMap((source) =>
			[
				{ name: "exact pins", tool: "ruff", suffix: "", exitCode: 0, accepted: true },
				{
					name: "F4-1 Ruff prefix collision",
					tool: "ruff",
					suffix: "0",
					exitCode: 0,
					accepted: false,
				},
				{
					name: "F4-2 golangci prefix collision",
					tool: "golangci-lint",
					suffix: "0",
					exitCode: 0,
					accepted: false,
				},
				{
					name: "F4-2 pin outside version field",
					tool: "golangci-lint",
					suffix: " other",
					exitCode: 0,
					accepted: false,
				},
				{
					name: "F4-3 Ruff command failure",
					tool: "ruff",
					suffix: "",
					exitCode: 1,
					accepted: false,
				},
				{
					name: "F4-4 golangci command failure",
					tool: "golangci-lint",
					suffix: "",
					exitCode: 1,
					accepted: false,
				},
			].map((scenario) => ({ ...scenario, source })),
		),
	)(
		"provisions only successful pinned tools: $source / $name",
		async ({ source, tool, suffix, exitCode, accepted }) => {
			const workflow = parseYaml(fs.readFileSync(".gitea/workflows/ci.yml", "utf8"));
			const step = workflow.jobs["quality-gate"].steps.find(
				(entry: { name?: string }) => entry.name === "Provision lint tools from runner tool store",
			);
			const directory = fs.mkdtempSync(path.join(os.tmpdir(), "aislop-provision-"));
			try {
				const binaryDirectory = path.join(directory, "bin");
				fs.mkdirSync(binaryDirectory);
				fs.symlinkSync(process.execPath, path.join(binaryDirectory, "node"));
				for (const command of ["mkdir", "ln"]) {
					fs.symlinkSync(`/bin/${command}`, path.join(binaryDirectory, command));
				}
				fs.mkdirSync(path.join(directory, "scripts"));
				for (const script of ["read-tool-pin.mjs", "install-tools.mjs"]) {
					fs.copyFileSync(path.join("scripts", script), path.join(directory, "scripts", script));
				}
				// Redirect every runner-only search path so installed host tools cannot satisfy the test.
				const script = step.run.replace(
					/\/(?:opt|usr)\//g,
					(prefix: string) => `${directory}/runner${prefix}`,
				);
				const candidateDirectory =
					source === "PATH"
						? binaryDirectory
						: source === "tool store"
							? path.join(directory, "runner/usr/local/bin")
							: path.join(directory, "tools/bin");
				fs.mkdirSync(candidateDirectory, { recursive: true });
				for (const name of ["ruff", "golangci-lint"]) {
					const pin = spawnSync(process.execPath, ["scripts/read-tool-pin.mjs", name], {
						encoding: "utf8",
					});
					expect(pin.status).toBe(0);
					const version = pin.stdout.trim();
					const reported = name === tool ? version + suffix : version;
					const banner =
						name === "ruff"
							? `ruff ${reported}`
							: `golangci-lint has version ${suffix === " other" ? `9.9.9 built with ${version}` : `${reported} built with go1.26.0`}`;
					fs.writeFileSync(
						path.join(candidateDirectory, name),
						`#!/bin/sh\nprintf '%s\\n' '${banner}'\nexit ${name === tool ? exitCode : 0}\n`,
						{ mode: 0o755 },
					);
				}
				const result = spawnSync("/bin/bash", ["-e", "-o", "pipefail", "-c", script], {
					cwd: directory,
					env: { PATH: binaryDirectory, GITHUB_PATH: path.join(directory, "github-path") },
					encoding: "utf8",
				});
				expect(result.error).toBeUndefined();
				expect(result.status, result.stdout + result.stderr).toBe(accepted ? 0 : 1);
				if (source !== "final verification") {
					expect(fs.existsSync(path.join(directory, "tools/bin", tool))).toBe(accepted);
				}
			} finally {
				await removeFixtureDirectory(directory);
			}
		},
	);

	it("configures Vitest to report coverage for all production source files", () => {
		expect(vitestConfiguration.test?.coverage).toMatchObject({
			provider: "v8",
			include: ["src/**/*.{ts,tsx}"],
			reporter: ["text-summary", "cobertura"],
			reportOnFailure: true,
		});

		const packageManifest = JSON.parse(fs.readFileSync("package.json", "utf8"));
		expect(packageManifest.scripts["test:coverage"]).toBe("vitest run --coverage");
		expect(packageManifest.devDependencies["@vitest/coverage-v8"]).toBe("5.0.3");
	});

	it("vendors the shared helper with the exact status context", () => {
		const helper = fs.readFileSync("ci/post-coverage-status.py", "utf8");

		expect(helper).toContain('"context": "pr-crew/coverage"');
		expect(helper).toContain('"state": state');
		expect(helper).toContain('f"{percent}% line coverage"');
	});

	it.skipIf(process.platform === "win32")(
		"posts the measured line percentage with a reproducible target URL",
		async () => {
			const temporaryDirectory = fs.mkdtempSync(path.join(os.tmpdir(), "aislop-status-helper-"));
			const reportPath = path.join(temporaryDirectory, "coverage.xml");
			fs.writeFileSync(
				reportPath,
				[
					"<coverage><packages><package><classes>",
					'<class filename="src/example.ts"><lines>',
					'<line number="1" hits="1"/><line number="2" hits="1"/>',
					'<line number="3" hits="0"/><line number="4" hits="1"/>',
					"</lines></class></classes></package></packages></coverage>",
				].join(""),
				"utf8",
			);

			try {
				const { body, stdout } = await captureStatusPost(reportPath);

				expect(body).toEqual({
					context: "pr-crew/coverage",
					state: "success",
					description: "75.0% line coverage",
					target_url: expect.stringMatching(/\/schoen\/aislop\/actions\/runs\/42$/),
				});
				expect(stdout).toContain("posted pr-crew/coverage success: 75.0% line coverage");
			} finally {
				await removeFixtureDirectory(temporaryDirectory);
			}
		},
	);

	it.skipIf(process.platform === "win32")(
		"posts an error status without masking a missing coverage report",
		async () => {
			const missingReport = path.join(
				os.tmpdir(),
				`aislop-missing-coverage-${process.pid}-${Date.now()}.xml`,
			);

			const { body, stderr, stdout } = await captureStatusPost(missingReport);

			expect(body).toMatchObject({
				context: "pr-crew/coverage",
				state: "error",
				description: "coverage measurement failed",
			});
			expect(stderr).toContain("coverage measurement failed: no Cobertura XML matched");
			expect(stdout).toBe("");
		},
	);

	it.skipIf(process.platform === "win32").each([
		{
			name: "malformed Cobertura XML",
			flag: "--cobertura",
			content: "<coverage><unclosed>",
			reason: "no element found",
		},
		{
			name: "Cobertura XML without source lines",
			flag: "--cobertura",
			content: "<coverage><packages/></coverage>",
			reason: "no source lines in Cobertura XML",
		},
		{
			name: "Cobertura line with non-integer hits",
			flag: "--cobertura",
			content:
				'<coverage><class filename="a.ts"><lines><line number="1" hits="many"/></lines></class></coverage>',
			reason: "invalid literal for int()",
		},
		{
			name: "coverage JSON that is not JSON",
			flag: "--coverage-json",
			content: "not json",
			reason: "Expecting value",
		},
		{
			name: "coverage JSON without totals",
			flag: "--coverage-json",
			content: "{}",
			reason: "'totals'",
		},
		{
			name: "coverage JSON whose totals are not an object",
			flag: "--coverage-json",
			content: '{"totals": []}',
			reason: "list indices must be integers",
		},
		{
			name: "coverage JSON with a non-numeric percentage",
			flag: "--coverage-json",
			content: '{"totals": {"percent_covered": "high"}}',
			reason: "could not convert string to float",
		},
	])("posts an error status for $name", async ({ flag, content, reason }) => {
		const temporaryDirectory = fs.mkdtempSync(path.join(os.tmpdir(), "aislop-coverage-bad-"));
		try {
			const reportPath = path.join(temporaryDirectory, "report");
			fs.writeFileSync(reportPath, content, "utf8");

			const { body, stderr, stdout } = await captureStatusPost(reportPath, [flag, reportPath]);

			expect(body).toMatchObject({
				context: "pr-crew/coverage",
				state: "error",
				description: "coverage measurement failed",
			});
			expect(stderr).toContain(`coverage measurement failed: `);
			expect(stderr).toContain(reason);
			expect(stdout).toBe("");
		} finally {
			await removeFixtureDirectory(temporaryDirectory);
		}
	});

	it.skipIf(process.platform === "win32")(
		"posts an error status when the coverage JSON file is missing",
		async () => {
			const missingReport = path.join(os.tmpdir(), `aislop-missing-json-${process.pid}.json`);

			const { body, stderr } = await captureStatusPost(missingReport, [
				"--coverage-json",
				missingReport,
			]);

			expect(body).toMatchObject({ state: "error", description: "coverage measurement failed" });
			expect(stderr).toContain("No such file or directory");
		},
	);

	it.skipIf(process.platform === "win32").each([
		{
			name: "exact node banner on exit 0 produces baked true",
			version: "24.18.0",
			banner: "v24.18.0",
			exitCode: 0,
			expectedState: "true",
			expectedExit: 0,
		},
		{
			name: "node command returning nonzero fails probe",
			version: "24.18.0",
			banner: "v24.18.0",
			exitCode: 1,
			expectedState: "false",
			expectedExit: 0,
		},
		{
			name: "node version prefix collision fails probe",
			version: "24.18.0",
			banner: "v24.18.00",
			exitCode: 0,
			expectedState: "false",
			expectedExit: 0,
		},
		{
			name: "missing image.env falls back to false",
			version: null,
			banner: null,
			exitCode: 0,
			expectedState: "false",
			expectedExit: 0,
		},
		{
			name: "unsupported or removed tool mode exits 2",
			version: "24.18.0",
			banner: "v24.18.0",
			exitCode: 0,
			expectedState: null,
			expectedExit: 2,
			tool: "python",
		},
		{
			name: "directory GITHUB_PATH publication failure reports false",
			version: "24.18.0",
			banner: "v24.18.0",
			exitCode: 0,
			expectedState: "false",
			expectedExit: 0,
			githubPathType: "directory",
		},
		{
			name: "absent parent GITHUB_PATH publication failure reports false",
			version: "24.18.0",
			banner: "v24.18.0",
			exitCode: 0,
			expectedState: "false",
			expectedExit: 0,
			githubPathType: "missing-parent",
		},
	])(
		"probes baked toolchain: $name",
		async ({
			version,
			banner,
			exitCode,
			expectedState,
			expectedExit,
			tool = "node",
			githubPathType = "file",
		}) => {
			const temporaryDirectory = fs.mkdtempSync(path.join(os.tmpdir(), "aislop-baked-toolchain-"));
			const githubOutputPath = path.join(temporaryDirectory, "github-output");
			let githubPath = path.join(temporaryDirectory, "github-path");
			fs.writeFileSync(githubOutputPath, "");
			if (githubPathType === "directory") {
				fs.mkdirSync(githubPath);
			} else if (githubPathType === "missing-parent") {
				githubPath = path.join(temporaryDirectory, "missing-parent-directory", "github-path");
			} else {
				fs.writeFileSync(githubPath, "");
			}

			try {
				let imageEnvPath = path.join(temporaryDirectory, "nonexistent.env");
				if (version !== null) {
					imageEnvPath = path.join(temporaryDirectory, "image.env");
					fs.writeFileSync(imageEnvPath, `FLEET_NODE_VERSION="${version}"\n`, "utf8");
				}

				const helperPath = path.resolve("ci/baked-toolchain.sh");
				const script = [
					banner !== null
						? `function /opt/fleet/node-${version}/bin/node { printf '%s\\n' "${banner}"; return ${exitCode}; }`
						: "",
					`source "${helperPath}" "${tool}"`,
				].join("\n");

				const result = spawnSync("/bin/bash", ["-c", script], {
					env: {
						...process.env,
						FLEET_IMAGE_ENV: imageEnvPath,
						GITHUB_OUTPUT: githubOutputPath,
						GITHUB_PATH: githubPath,
					},
					encoding: "utf8",
				});

				expect(result.status).toBe(expectedExit);
				if (expectedState !== null) {
					const outputContent = fs.readFileSync(githubOutputPath, "utf8");
					expect(outputContent).toContain(`${tool}=${expectedState}`);
					expect(result.stdout).toContain(`baked ${tool}: ${expectedState}`);

					if (expectedState === "true") {
						const pathContent = fs.readFileSync(githubPath, "utf8");
						expect(pathContent).toContain(`/opt/fleet/node-${version}/bin`);
					} else if (fs.existsSync(githubPath) && fs.statSync(githubPath).isFile()) {
						const pathContent = fs.readFileSync(githubPath, "utf8");
						expect(pathContent).not.toContain(`/opt/fleet/node-${version}/bin`);
					}
				}
			} finally {
				await removeFixtureDirectory(temporaryDirectory);
			}
		},
	);
});
