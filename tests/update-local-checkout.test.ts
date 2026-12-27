import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { removeFixtureDirectory } from "./helpers/remove-fixture-directory.js";
import { resolveBash } from "./helpers/resolve-bash.js";

const SCRIPT = path.resolve("scripts/update-local-checkout.sh");

let temporaryRoot: string;
let binaryDirectory: string;
let callLog: string;

beforeEach(() => {
	temporaryRoot = fs.mkdtempSync(path.join(os.tmpdir(), "aislop-update-checkout-"));
	binaryDirectory = path.join(temporaryRoot, "bin");
	callLog = path.join(temporaryRoot, "calls.log");
	fs.mkdirSync(binaryDirectory);
	fs.mkdirSync(path.join(temporaryRoot, ".git"));
	fs.writeFileSync(callLog, "");
});

afterEach(async () => {
	await removeFixtureDirectory(temporaryRoot);
});

// The stand-ins use shell builtins only, so PATH can hold the stand-in folder
// alone and no pnpm, npx or git installed on the host is reachable.
const writeFake = (name: string, lines: string[]): void => {
	fs.writeFileSync(path.join(binaryDirectory, name), ["#!/bin/sh", ...lines, ""].join("\n"), {
		mode: 0o755,
	});
};

const runUpdate = (packageManager: string, options: { pnpm: boolean }) => {
	fs.writeFileSync(path.join(temporaryRoot, "package.json"), JSON.stringify({ packageManager }));
	writeFake("git", [
		`printf 'git %s\\n' "$*" >>"$FAKE_LOG"`,
		`case "$*" in`,
		`  *"remote get-url gitea") echo https://gitea.fleet.sticktoitive.net/schoen/aislop.git ;;`,
		`  *"remote get-url origin") echo https://github.com/scanaislop/aislop.git ;;`,
		`  *" remote") printf 'origin\\ngitea\\n' ;;`,
		`  "rev-parse HEAD") echo reviewed-commit ;;`,
		`esac`,
	]);
	// Only the package.json read reaches the real Node.
	writeFake("node", [
		`case "$*" in`,
		`  *packageManager*) exec "$REAL_NODE" "$@" ;;`,
		`  -p*) echo reviewed-commit ;;`,
		`  *) printf 'node %s\\n' "$*" >>"$FAKE_LOG" ;;`,
		`esac`,
	]);
	writeFake("npx", [`printf 'npx %s\\n' "$*" >>"$FAKE_LOG"`]);
	if (options.pnpm) writeFake("pnpm", [`printf 'pnpm %s\\n' "$*" >>"$FAKE_LOG"`]);

	// Git for Windows' bash prepends its own directories to PATH at startup, so
	// PATH is narrowed from inside the shell through BASH_ENV.
	const environmentFile = path.join(temporaryRoot, "environment.sh");
	fs.writeFileSync(
		environmentFile,
		[
			`if command -v cygpath >/dev/null 2>&1; then`,
			`  PATH="$(cygpath -u "$FAKE_BINARY_DIRECTORY")"`,
			`else`,
			`  PATH="$FAKE_BINARY_DIRECTORY"`,
			`fi`,
			"",
		].join("\n"),
	);
	return spawnSync(resolveBash(), [SCRIPT], {
		cwd: temporaryRoot,
		encoding: "utf8",
		env: {
			...process.env,
			AISLOP_HOME: temporaryRoot,
			BASH_ENV: environmentFile,
			FAKE_BINARY_DIRECTORY: binaryDirectory,
			FAKE_LOG: callLog,
			REAL_NODE: process.execPath,
		},
	});
};

const calls = (): string[] => fs.readFileSync(callLog, "utf8").trim().split("\n").filter(Boolean);

const packageManagerCalls = (): string[] => calls().filter((call) => /^(pnpm|npx) /.test(call));

describe("update-local-checkout.sh", () => {
	it("runs the pinned pnpm through npx when pnpm is not on PATH (issue 321)", () => {
		const result = runUpdate("pnpm@1.2.3+sha512.abcdef", { pnpm: false });

		expect(result.status, result.stdout + result.stderr).toBe(0);
		expect(packageManagerCalls()).toEqual([
			"npx -y pnpm@1.2.3 install --frozen-lockfile",
			"npx -y pnpm@1.2.3 build",
		]);
	});

	it("uses the pnpm on PATH and fetches from the Gitea remote", () => {
		const result = runUpdate("pnpm@1.2.3", { pnpm: true });

		expect(result.status, result.stdout + result.stderr).toBe(0);
		expect(packageManagerCalls()).toEqual(["pnpm install --frozen-lockfile", "pnpm build"]);
		expect(calls().some((call) => call.includes(" fetch gitea schoen/main"))).toBe(true);
	});

	it("stops when pnpm is absent and package.json pins no pnpm version", () => {
		const result = runUpdate("yarn@4.0.0", { pnpm: false });

		expect(result.status).not.toBe(0);
		expect(result.stderr).toContain("packageManager");
		expect(packageManagerCalls()).toEqual([]);
	});

	// macOS ships Bash 3.2 as /bin/bash, which parses less than later releases.
	it.runIf(process.platform === "darwin")(
		"parses under the stock macOS Bash",
		{ tags: ["OsSpecific"] },
		() => {
			const result = spawnSync("/bin/bash", ["-n", SCRIPT], { encoding: "utf8" });

			expect(result.status, result.stderr).toBe(0);
		},
	);
});
