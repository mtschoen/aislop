import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { DEFAULT_RULES_YAML } from "../../../src/config/defaults.js";
import { loadArchitectureRules } from "../../../src/engines/architecture/rule-loader.js";

const REPO_ROOT = fileURLToPath(new URL("../../..", import.meta.url));
const EXAMPLE_RULES_PATH = path.join(REPO_ROOT, "examples", "architecture-rules.yml");

describe("loadArchitectureRules", () => {
	beforeEach(() => {
		vi.spyOn(fs, "existsSync");
		vi.spyOn(fs, "readFileSync");
	});

	afterEach(() => {
		vi.restoreAllMocks();
	});

	it("returns empty rules and no errors when file does not exist", () => {
		vi.mocked(fs.existsSync).mockReturnValue(false);

		expect(loadArchitectureRules("/repo/missing.yml")).toEqual({ rules: [], errors: [] });
		const fileCalls = vi
			.mocked(fs.readFileSync)
			.mock.calls.filter(([filePath]) => String(filePath).startsWith("/repo/"));
		expect(fileCalls).toEqual([]);
	});

	it("returns empty rules and no errors for comment-only DEFAULT_RULES_YAML and null rules", () => {
		vi.mocked(fs.existsSync).mockReturnValue(true);
		vi.mocked(fs.readFileSync).mockReturnValue(DEFAULT_RULES_YAML);
		expect(loadArchitectureRules("/repo/default.yml")).toEqual({ rules: [], errors: [] });

		vi.mocked(fs.readFileSync).mockReturnValue("rules:\n");
		expect(loadArchitectureRules("/repo/null-rules.yml")).toEqual({ rules: [], errors: [] });
	});

	it("reports an error with line number when YAML syntax is invalid", () => {
		vi.mocked(fs.existsSync).mockReturnValue(true);
		vi.mocked(fs.readFileSync).mockReturnValue("rules:\n  - name: broken\n    match: [\n");

		const result = loadArchitectureRules("/repo/bad.yml");
		expect(result.rules).toEqual([]);
		expect(result.errors).toHaveLength(1);
		expect(result.errors[0].message).toContain("Invalid YAML");
		expect(result.errors[0].line).toBeGreaterThan(0);
	});

	it("reports an error when the rules file cannot be read", () => {
		vi.mocked(fs.existsSync).mockReturnValue(true);
		vi.mocked(fs.readFileSync).mockImplementation(() => {
			throw new Error("EACCES");
		});

		const result = loadArchitectureRules("/repo/unreadable.yml");
		expect(result.rules).toEqual([]);
		expect(result.errors).toEqual([
			{ message: expect.stringContaining("Failed to read architecture rules file") },
		]);
	});

	it("rejects non-object root, missing rules key, and non-array rules", () => {
		vi.mocked(fs.existsSync).mockReturnValue(true);

		vi.mocked(fs.readFileSync).mockReturnValue("- item1\n- item2\n");
		expect(loadArchitectureRules("/repo/array-root.yml").errors[0].message).toContain(
			"YAML mapping",
		);

		vi.mocked(fs.readFileSync).mockReturnValue("other: true\n");
		expect(loadArchitectureRules("/repo/missing-rules.yml").errors[0].message).toContain(
			"missing required top-level 'rules'",
		);

		vi.mocked(fs.readFileSync).mockReturnValue("rules: not-a-list\n");
		expect(loadArchitectureRules("/repo/non-array.yml").errors[0].message).toContain(
			"must be a list",
		);
	});

	it("validates rule types, required fields, optional field types, and unknown keys", () => {
		vi.mocked(fs.existsSync).mockReturnValue(true);
		vi.mocked(fs.readFileSync).mockReturnValue(`
rules:
  - name: bad-type
    type: forbid_everything
    severity: error
  - name: old-example-keys
    type: forbid_import
    module: axios
    severity: error
  - name: missing-forbid-pattern-fields
    type: forbid_pattern
    severity: warning
  - name: bad-optionals
    type: forbid_pattern
    where: "src/**/*.cs"
    pattern: "NativeInterop"
    severity: invalid
    except: []
    includeTests: "yes"
    message: ""
`);

		const result = loadArchitectureRules("/repo/invalid-entries.yml");
		expect(result.rules).toEqual([]);
		const messages = result.errors.map((e) => e.message).join("\n");
		expect(messages).toContain("rule 'bad-type': unknown or missing rule type");
		expect(messages).toContain("rule 'old-example-keys': unknown key(s): module");
		expect(messages).toContain(
			"rule 'old-example-keys': 'forbid_import' requires a non-empty string 'match'",
		);
		expect(messages).toContain("rule 'missing-forbid-pattern-fields': 'forbid_pattern' requires");
		expect(messages).toContain("rule 'bad-optionals': 'severity' must be one of");
		expect(messages).toContain("rule 'bad-optionals': 'except' must be");
		expect(messages).toContain("rule 'bad-optionals': 'includeTests' must be a boolean");
		expect(messages).toContain("rule 'bad-optionals': 'message' must be a non-empty string");
	});

	it("keeps valid rules while reporting errors for invalid entries in the same file", () => {
		vi.mocked(fs.existsSync).mockReturnValue(true);
		vi.mocked(fs.readFileSync).mockReturnValue(`
rules:
  - name: no-react
    type: forbid_import
    match: react
    severity: warning
  - type: require_pattern
    path: "src/**"
    pattern: "catch"
    severity: error
  - name: ui-no-native
    type: forbid_pattern
    where:
      - "src/Ui/**/*.cs"
      - "src/Ui/**/*.csproj"
    except: "src/Ui/Adapters/**"
    pattern:
      - "NativeInterop"
      - "Native.csproj"
    severity: error
    includeTests: false
    message: "Do not call native interop from UI"
`);

		const result = loadArchitectureRules("/repo/mixed.yml");
		expect(result.rules).toEqual([
			{
				name: "no-react",
				type: "forbid_import",
				match: "react",
				severity: "warning",
			},
			{
				name: "ui-no-native",
				type: "forbid_pattern",
				where: ["src/Ui/**/*.cs", "src/Ui/**/*.csproj"],
				except: "src/Ui/Adapters/**",
				pattern: ["NativeInterop", "Native.csproj"],
				severity: "error",
				includeTests: false,
				message: "Do not call native interop from UI",
			},
		]);
		expect(result.errors.map((e) => e.message).join("\n")).toContain("rules[1]: missing required");
		expect(result.errors.map((e) => e.message).join("\n")).toContain(
			"rules[1]: unknown key(s): path",
		);
	});

	it("loads the repository examples/architecture-rules.yml with zero validation errors", () => {
		vi.restoreAllMocks();
		const result = loadArchitectureRules(EXAMPLE_RULES_PATH);
		expect(result.errors).toEqual([]);
		expect(result.rules.map((r) => r.type)).toEqual([
			"forbid_import",
			"forbid_import_from_path",
			"require_pattern",
			"forbid_pattern",
		]);
	});
});
