import type { Node } from "web-tree-sitter";
import { parseCsharp } from "../../utils/csharp-parser.js";
import type { Diagnostic } from "../types.js";
import { pushFinding } from "./csharp-shared.js";

const STRINGLY_DICTIONARY_RULE = "ai-slop/csharp-stringly-dictionary-literal";

// Closed lists: the dictionary types that take a keyed initializer, and the
// spellings of a string key. A using-alias for either is not resolved.
const DICTIONARY_TYPES = new Set([
	"Dictionary",
	"SortedDictionary",
	"ConcurrentDictionary",
	"SortedList",
]);
const NESTED_VALUE_TYPES = new Set([
	"Dictionary",
	"SortedDictionary",
	"ConcurrentDictionary",
	"SortedList",
	"IDictionary",
	"IReadOnlyDictionary",
]);
const SEQUENCE_VALUE_TYPES = new Set([
	"List",
	"IList",
	"IReadOnlyList",
	"IEnumerable",
	"ICollection",
	"IReadOnlyCollection",
	"HashSet",
	"ImmutableArray",
]);
const STRING_KEY_SPELLINGS = new Set([
	"string",
	"String",
	"System.String",
	"global::System.String",
]);
const STRING_LITERAL_TYPES = new Set([
	"string_literal",
	"verbatim_string_literal",
	"raw_string_literal",
]);

// The identifier a type is spelled with, ignoring any namespace qualification.
const simpleTypeName = (type: Node): string | null => {
	if (type.type === "identifier") return type.text;
	if (type.type === "generic_name") return type.namedChildren[0]?.text ?? null;
	if (type.type === "qualified_name") {
		const last = type.namedChildren[type.namedChildren.length - 1];
		return last === undefined ? null : simpleTypeName(last);
	}
	return null;
};

const genericName = (type: Node): Node | null => {
	if (type.type === "generic_name") return type;
	if (type.type !== "qualified_name") return null;
	const last = type.namedChildren[type.namedChildren.length - 1];
	return last === undefined ? null : genericName(last);
};

// What a structured value type is, for the message; null for every other value type.
const describeStructuredValue = (valueType: Node): string | null => {
	if (valueType.type === "array_type" || valueType.type === "tuple_type") {
		return "The values are positional (arrays or tuples), so meaning lives in the index.";
	}
	const generic = genericName(valueType);
	const name = generic === null ? null : simpleTypeName(generic);
	if (name === null) return null;
	if (NESTED_VALUE_TYPES.has(name)) return "The values are dictionaries (nested lookup).";
	if (SEQUENCE_VALUE_TYPES.has(name)) {
		return "The values are positional (lists), so meaning lives in the index.";
	}
	return null;
};

// The value description of a `Dictionary<string, V>`-shaped type with a structured V,
// or null for any other type.
const structuredDictionaryValues = (type: Node | null): string | null => {
	if (type === null) return null;
	const generic = genericName(type);
	if (generic === null) return null;
	const name = simpleTypeName(generic);
	if (name === null || !DICTIONARY_TYPES.has(name)) return null;
	const typeArguments = generic.namedChildren.find((child) => child.type === "type_argument_list");
	const [key, valueType] = typeArguments?.namedChildren ?? [];
	if (key === undefined || valueType === undefined) return null;
	if (!STRING_KEY_SPELLINGS.has(key.text.replace(/\s+/g, "").replace(/\?$/, ""))) return null;
	return describeStructuredValue(valueType);
};

const isStringLiteral = (node: Node | undefined): boolean =>
	node !== undefined && STRING_LITERAL_TYPES.has(node.type);

// `["key"] = value` or `{ "key", value }`; any other key expression is not a literal.
const entryHasLiteralKey = (entry: Node): boolean => {
	if (entry.type === "initializer_expression") return isStringLiteral(entry.namedChildren[0]);
	if (entry.type !== "assignment_expression") return false;
	const target = entry.namedChildren[0];
	if (target?.type !== "element_binding_expression") return false;
	const argument = target.namedChildren[0];
	return argument?.type === "argument" && isStringLiteral(argument.namedChildren[0]);
};

const literalKeyCount = (creation: Node): number => {
	const initializer = creation.namedChildren.find(
		(child) => child.type === "initializer_expression",
	);
	if (initializer === undefined) return 0;
	return initializer.namedChildren.filter(entryHasLiteralKey).length;
};

// The declared type that a target-typed `new(...)` takes its dictionary type from:
// a field or local `Type name = new(...)`, or a property `Type Name { get; } = new(...)`.
const declaredTypeOf = (creation: Node): Node | null => {
	const parent = creation.parent;
	if (parent === null) return null;
	if (parent.type === "property_declaration") return parent.childForFieldName("type") ?? null;
	if (parent.type !== "variable_declarator") return null;
	return parent.parent?.childForFieldName("type") ?? null;
};

interface Literal {
	readonly line: number;
	readonly keyCount: number;
	readonly values: string;
}

const literalOf = (node: Node): Literal | null => {
	let type: Node | null;
	let anchor: Node;
	if (node.type === "object_creation_expression") {
		type = node.childForFieldName("type") ?? null;
		anchor = node;
	} else if (node.type === "implicit_object_creation_expression") {
		type = declaredTypeOf(node);
		anchor = type ?? node;
	} else {
		return null;
	}
	const values = structuredDictionaryValues(type);
	if (values === null) return null;
	const keyCount = literalKeyCount(node);
	if (keyCount === 0) return null;
	return { line: anchor.startPosition.row, keyCount, values };
};

const messageFor = (literal: Literal): string => {
	const noun = literal.keyCount === 1 ? "key" : "keys";
	return `Hard-coded lookup table written as a string-keyed dictionary literal with ${literal.keyCount} string-literal ${noun}. ${literal.values}`;
};

const HELP =
	"Replace it with a small typed row class (named fields, one row per entry) and a TryFind-style lookup method. Use named constants for names that are matched in more than one place.";

/**
 * One finding per outermost string-keyed dictionary literal with structured values,
 * on the line where its creation (or, for a target-typed `new()`, its declaration)
 * starts. Under-reports when the bundled C# grammar is unavailable.
 */
export const flagStringlyDictionaryLiterals = async (
	source: string,
	relPath: string,
	out: Diagnostic[],
): Promise<void> => {
	const root = await parseCsharp(source);
	if (root === null) return;
	const literals: Literal[] = [];
	const pending: Node[] = [root];
	while (pending.length > 0) {
		const node = pending.pop() as Node;
		const literal = literalOf(node);
		if (literal !== null) {
			literals.push(literal);
			continue;
		}
		pending.push(...node.namedChildren);
	}
	literals.sort((left, right) => left.line - right.line);
	for (const literal of literals) {
		pushFinding(out, relPath, STRINGLY_DICTIONARY_RULE, literal.line, messageFor(literal), HELP);
	}
};
