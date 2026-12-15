import { relativePosix } from "../../utils/paths.js";
import type { Diagnostic, Engine, EngineContext, EngineResult } from "../types.js";
import { checkRules } from "./matchers.js";
import { loadArchitectureRules } from "./rule-loader.js";

const ENGINE_NAME = "architecture" as const;

export const architectureEngine: Engine = {
	name: ENGINE_NAME,

	async run(context: EngineContext): Promise<EngineResult> {
		if (!context.config.architectureRulesPath) {
			return {
				engine: ENGINE_NAME,
				diagnostics: [],
				elapsed: 0,
				skipped: true,
				skipReason: "No architecture rules configured",
			};
		}

		const { rules, errors } = loadArchitectureRules(context.config.architectureRulesPath);
		if (errors.length === 0 && rules.length === 0) {
			return {
				engine: ENGINE_NAME,
				diagnostics: [],
				elapsed: 0,
				skipped: true,
				skipReason: "No rules found in rules file",
			};
		}

		const rulesFilePath = relativePosix(
			context.rootDirectory,
			context.config.architectureRulesPath,
		);
		const invalidRuleDiagnostics: Diagnostic[] = errors.map((error) => ({
			filePath: rulesFilePath,
			engine: ENGINE_NAME,
			rule: "architecture/invalid-rules",
			severity: "error",
			message: error.message,
			help: "Fix the architecture rules file schema or YAML syntax; see docs/rules.md",
			line: error.line ?? 0,
			column: 0,
			category: "Architecture",
			fixable: false,
		}));

		const ruleDiagnostics = rules.length > 0 ? await checkRules(context, rules) : [];

		return {
			engine: ENGINE_NAME,
			diagnostics: [...invalidRuleDiagnostics, ...ruleDiagnostics],
			elapsed: 0,
			skipped: false,
		};
	},
};
