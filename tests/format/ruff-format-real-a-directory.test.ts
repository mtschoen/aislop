import { beforeEach, describe, expect, it, vi } from "vitest";
import { DEFAULT_CONFIG } from "../../src/config/defaults.js";
import { runRuffFormat } from "../../src/engines/format/ruff-format.js";
import type { EngineContext } from "../../src/engines/types.js";

vi.mock("../../src/utils/subprocess.js", () => ({ runSubprocess: vi.fn() }));
vi.mock("../../src/engines/python-targets.js", async (importOriginal) => {
	const actual = await importOriginal<typeof import("../../src/engines/python-targets.js")>();
	return { ...actual, getPythonTargets: vi.fn(() => ["a/m.py", "pkg/n.py"]) };
});

import { runSubprocess } from "../../src/utils/subprocess.js";

const context: EngineContext = {
	rootDirectory: "/tmp",
	languages: ["python"],
	frameworks: [],
	installedTools: { ruff: true },
	config: {
		quality: DEFAULT_CONFIG.quality,
		security: DEFAULT_CONFIG.security,
		lint: DEFAULT_CONFIG.lint,
	},
};

beforeEach(() => {
	vi.mocked(runSubprocess).mockReset();
});

describe("ruff format diagnostics keep a real top-level a/ directory", () => {
	it("does not strip a/ when ruff prints a plain relative path", async () => {
		// Header lines recorded from ruff 0.17.1: plain relative paths, a/m.py is a real file.
		vi.mocked(runSubprocess).mockResolvedValue({
			exitCode: 1,
			stdout: "--- a/m.py\n+++ a/m.py\n@@ -1 +1 @@\n--- pkg/n.py\n+++ pkg/n.py\n",
			stderr: "",
		});

		const findings = await runRuffFormat(context);

		expect(findings.map((finding) => finding.filePath)).toEqual(["a/m.py", "pkg/n.py"]);
	});

	it("still strips a git-style a/ prefix when only the stripped path is a target", async () => {
		vi.mocked(runSubprocess).mockResolvedValue({
			exitCode: 1,
			stdout: "--- a/pkg/n.py\n+++ b/pkg/n.py\n",
			stderr: "",
		});

		const findings = await runRuffFormat(context);

		expect(findings.map((finding) => finding.filePath)).toEqual(["pkg/n.py"]);
	});
});
