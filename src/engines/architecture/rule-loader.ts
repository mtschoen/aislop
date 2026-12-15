import fs from "node:fs";
import YAML from "yaml";
import type { Severity } from "../types.js";

type ArchitectureRuleType =
	| "forbid_import"
	| "forbid_import_from_path"
	| "require_pattern"
	| "forbid_pattern";

export interface ArchitectureRule {
	name: string;
	type: ArchitectureRuleType;
	match?: string;
	from?: string;
	forbid?: string;
	pattern?: string | string[];
	where?: string | string[];
	except?: string | string[];
	message?: string;
	includeTests?: boolean;
	severity: Severity;
}

interface ArchitectureRuleLoadError {
	message: string;
	line?: number;
}

export interface ArchitectureRuleLoadResult {
	rules: ArchitectureRule[];
	errors: ArchitectureRuleLoadError[];
}

const VALID_SEVERITIES = new Set<Severity>(["error", "warning", "info"]);
const VALID_RULE_TYPES = new Set<ArchitectureRuleType>([
	"forbid_import",
	"forbid_import_from_path",
	"require_pattern",
	"forbid_pattern",
]);

const COMMON_KEYS = ["name", "type", "severity", "except", "message", "includeTests"] as const;

const ALLOWED_KEYS_BY_TYPE: Record<ArchitectureRuleType, ReadonlySet<string>> = {
	forbid_import: new Set([...COMMON_KEYS, "match"]),
	forbid_import_from_path: new Set([...COMMON_KEYS, "from", "forbid"]),
	require_pattern: new Set([...COMMON_KEYS, "where", "pattern"]),
	forbid_pattern: new Set([...COMMON_KEYS, "where", "pattern"]),
};

const ALL_ALLOWED_KEYS = new Set<string>([
	...COMMON_KEYS,
	"match",
	"from",
	"forbid",
	"where",
	"pattern",
]);

const isPlainObject = (value: unknown): value is Record<string, unknown> =>
	typeof value === "object" && value !== null && !Array.isArray(value);

const isNonEmptyString = (value: unknown): value is string =>
	typeof value === "string" && value.trim().length > 0;

const isNonEmptyStringOrList = (value: unknown): value is string | string[] =>
	isNonEmptyString(value) ||
	(Array.isArray(value) && value.length > 0 && value.every(isNonEmptyString));

const extractYamlErrorLine = (error: unknown): number | undefined => {
	if (typeof error !== "object" || error === null || !("linePos" in error)) return undefined;
	const linePos = (error as { linePos?: unknown }).linePos;
	if (!Array.isArray(linePos) || linePos.length === 0) return undefined;
	const line = (linePos[0] as { line?: unknown } | undefined)?.line;
	return typeof line === "number" && Number.isFinite(line) ? line : undefined;
};

const validateTypeFields = (
	entry: Record<string, unknown>,
	type: ArchitectureRuleType,
	label: string,
	ruleErrors: string[],
): void => {
	switch (type) {
		case "forbid_import":
			if (!isNonEmptyString(entry.match)) {
				ruleErrors.push(`${label}: 'forbid_import' requires a non-empty string 'match'`);
			}
			break;
		case "forbid_import_from_path":
			if (!isNonEmptyString(entry.from)) {
				ruleErrors.push(`${label}: 'forbid_import_from_path' requires a non-empty string 'from'`);
			}
			if (!isNonEmptyString(entry.forbid)) {
				ruleErrors.push(`${label}: 'forbid_import_from_path' requires a non-empty string 'forbid'`);
			}
			break;
		case "require_pattern":
			if (!isNonEmptyStringOrList(entry.where)) {
				ruleErrors.push(
					`${label}: 'require_pattern' requires a non-empty string or string list 'where'`,
				);
			}
			if (!isNonEmptyString(entry.pattern)) {
				ruleErrors.push(`${label}: 'require_pattern' requires a non-empty string 'pattern'`);
			}
			break;
		case "forbid_pattern":
			if (!isNonEmptyStringOrList(entry.where)) {
				ruleErrors.push(
					`${label}: 'forbid_pattern' requires a non-empty string or string list 'where'`,
				);
			}
			if (!isNonEmptyStringOrList(entry.pattern)) {
				ruleErrors.push(
					`${label}: 'forbid_pattern' requires a non-empty string or string list 'pattern'`,
				);
			}
			break;
	}
};

const validateOptionalFields = (
	entry: Record<string, unknown>,
	label: string,
	ruleErrors: string[],
): void => {
	if (entry.except !== undefined && !isNonEmptyStringOrList(entry.except)) {
		ruleErrors.push(`${label}: 'except' must be a non-empty string or list of non-empty strings`);
	}
	if (entry.message !== undefined && !isNonEmptyString(entry.message)) {
		ruleErrors.push(`${label}: 'message' must be a non-empty string`);
	}
	if (entry.includeTests !== undefined && typeof entry.includeTests !== "boolean") {
		ruleErrors.push(`${label}: 'includeTests' must be a boolean`);
	}
};

const validateRuleEntry = (
	rawEntry: unknown,
	index: number,
): { rule?: ArchitectureRule; errors: ArchitectureRuleLoadError[] } => {
	if (!isPlainObject(rawEntry)) {
		return { errors: [{ message: `rules[${index}]: rule entry must be a YAML mapping` }] };
	}

	const trimmedName = isNonEmptyString(rawEntry.name) ? rawEntry.name.trim() : null;
	const label = trimmedName !== null ? `rule '${trimmedName}'` : `rules[${index}]`;
	const ruleErrors: string[] = [];

	if (trimmedName === null) {
		ruleErrors.push(`${label}: missing required non-empty string 'name'`);
	}

	const validSeverity =
		typeof rawEntry.severity === "string" && VALID_SEVERITIES.has(rawEntry.severity as Severity);
	if (!validSeverity) {
		ruleErrors.push(`${label}: 'severity' must be one of 'error', 'warning', or 'info'`);
	}

	const validType =
		typeof rawEntry.type === "string" &&
		VALID_RULE_TYPES.has(rawEntry.type as ArchitectureRuleType);
	if (!validType) {
		const given = rawEntry.type === undefined ? "missing" : `'${String(rawEntry.type)}'`;
		ruleErrors.push(
			`${label}: unknown or missing rule type (${given}); expected one of ${[...VALID_RULE_TYPES].join(", ")}`,
		);
	}

	const allowedKeys = validType
		? ALLOWED_KEYS_BY_TYPE[rawEntry.type as ArchitectureRuleType]
		: ALL_ALLOWED_KEYS;
	const unknownKeys = Object.keys(rawEntry).filter((key) => !allowedKeys.has(key));
	if (unknownKeys.length > 0) {
		ruleErrors.push(`${label}: unknown key(s): ${unknownKeys.join(", ")}`);
	}

	if (validType) {
		validateTypeFields(rawEntry, rawEntry.type as ArchitectureRuleType, label, ruleErrors);
	}
	validateOptionalFields(rawEntry, label, ruleErrors);

	if (ruleErrors.length > 0) {
		return { errors: ruleErrors.map((message) => ({ message })) };
	}

	const rule: ArchitectureRule = {
		name: (rawEntry.name as string).trim(),
		type: rawEntry.type as ArchitectureRuleType,
		severity: rawEntry.severity as Severity,
	};
	if (rawEntry.match !== undefined) rule.match = rawEntry.match as string;
	if (rawEntry.from !== undefined) rule.from = rawEntry.from as string;
	if (rawEntry.forbid !== undefined) rule.forbid = rawEntry.forbid as string;
	if (rawEntry.pattern !== undefined) rule.pattern = rawEntry.pattern as string | string[];
	if (rawEntry.where !== undefined) rule.where = rawEntry.where as string | string[];
	if (rawEntry.except !== undefined) rule.except = rawEntry.except as string | string[];
	if (rawEntry.message !== undefined) rule.message = rawEntry.message as string;
	if (rawEntry.includeTests !== undefined) rule.includeTests = rawEntry.includeTests as boolean;

	return { rule, errors: [] };
};

export const loadArchitectureRules = (rulesPath: string): ArchitectureRuleLoadResult => {
	if (!fs.existsSync(rulesPath)) return { rules: [], errors: [] };

	let content: string;
	try {
		content = fs.readFileSync(rulesPath, "utf-8");
	} catch (error) {
		const detail = error instanceof Error ? error.message : String(error);
		return {
			rules: [],
			errors: [{ message: `Failed to read architecture rules file: ${detail}` }],
		};
	}

	let parsed: unknown;
	try {
		parsed = YAML.parse(content);
	} catch (error) {
		const detail = error instanceof Error ? error.message : String(error);
		return {
			rules: [],
			errors: [
				{
					message: `Invalid YAML in architecture rules file: ${detail}`,
					line: extractYamlErrorLine(error),
				},
			],
		};
	}

	if (parsed === null || parsed === undefined) {
		return { rules: [], errors: [] };
	}

	if (!isPlainObject(parsed)) {
		return {
			rules: [],
			errors: [{ message: "Architecture rules file must be a YAML mapping with a 'rules' list" }],
		};
	}

	const topLevelKeys = Object.keys(parsed);
	if (!("rules" in parsed)) {
		return {
			rules: [],
			errors: [{ message: "Architecture rules file is missing required top-level 'rules' list" }],
		};
	}

	const unknownTopLevel = topLevelKeys.filter((key) => key !== "rules");
	if (parsed.rules === null || parsed.rules === undefined) {
		if (unknownTopLevel.length === 0) {
			return { rules: [], errors: [] };
		}
		return {
			rules: [],
			errors: [
				{
					message: `Unknown top-level key(s) in architecture rules file: ${unknownTopLevel.join(", ")}`,
				},
			],
		};
	}

	if (!Array.isArray(parsed.rules)) {
		return {
			rules: [],
			errors: [{ message: "Architecture rules file top-level 'rules' must be a list" }],
		};
	}

	const rules: ArchitectureRule[] = [];
	const errors: ArchitectureRuleLoadError[] = [];
	if (unknownTopLevel.length > 0) {
		errors.push({
			message: `Unknown top-level key(s) in architecture rules file: ${unknownTopLevel.join(", ")}`,
		});
	}

	for (let i = 0; i < parsed.rules.length; i++) {
		const result = validateRuleEntry(parsed.rules[i], i);
		if (result.rule) rules.push(result.rule);
		errors.push(...result.errors);
	}

	return { rules, errors };
};
