import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { detectCSharpPatterns } from "../src/engines/ai-slop/csharp-patterns.js";
import type { EngineContext } from "../src/engines/types.js";

const RULE = "ai-slop/csharp-stringly-dictionary-literal";

const ctx = (root: string): EngineContext => ({
	rootDirectory: root,
	languages: ["csharp"],
	frameworks: [],
	installedTools: {},
	config: {
		quality: { maxFunctionLoc: 80, maxFileLoc: 400, maxNesting: 5, maxParams: 6 },
		security: { audit: false, auditTimeout: 0 },
		lint: { typecheck: false, expoDoctor: false },
	},
});

const scan = async (body: string, relativePath = "A.cs") => {
	const root = fs.mkdtempSync(path.join(os.tmpdir(), "aislop-sdl-"));
	const target = path.join(root, relativePath);
	fs.mkdirSync(path.dirname(target), { recursive: true });
	fs.writeFileSync(target, body);
	const diagnostics = await detectCSharpPatterns(ctx(root));
	return diagnostics.filter((diagnostic) => diagnostic.rule === RULE);
};

describe("csharp-stringly-dictionary-literal", () => {
	it("flags the indexer initializer form", async () => {
		const found = await scan(
			`class A {
	static readonly Dictionary<string, int[]> k = new Dictionary<string, int[]>
	{
		["one"] = new[] { 1 },
		["two"] = new[] { 2 },
	};
}`,
		);
		expect(found).toHaveLength(1);
		expect(found[0].line).toBe(2);
		expect(found[0].severity).toBe("warning");
		expect(found[0].fixable).toBe(false);
		expect(found[0].message).toContain("2 string-literal keys");
	});

	it("flags the collection initializer form", async () => {
		const found = await scan(
			`class A { void M() { var x = new Dictionary<string, (int, int)> { { "a", (1, 1) }, { "b", (2, 2) }, { "c", (3, 3) } }; } }`,
		);
		expect(found).toHaveLength(1);
		expect(found[0].message).toContain("3 string-literal keys");
	});

	it("flags a target-typed new() that starts on the next line, at the declaration line", async () => {
		const found = await scan(
			`class A {
	static readonly Dictionary<string, List<string>> k =
		new()
		{
			["a"] = new() { "x" },
		};
}`,
		);
		expect(found).toHaveLength(1);
		expect(found[0].line).toBe(2);
	});

	it("flags target-typed new(args) on a local", async () => {
		const found = await scan(
			`class A { void M() { Dictionary<string, int[]> d = new(StringComparer.Ordinal) { ["a"] = new[] { 1 } }; } }`,
		);
		expect(found).toHaveLength(1);
	});

	it("accepts constructor arguments, qualification and String spelling", async () => {
		const found = await scan(
			`class A {
	void M() {
		var x = new System.Collections.Generic.Dictionary<String, int[]>(StringComparer.Ordinal) { ["a"] = new[] { 1 } };
		var y = new SortedDictionary<System.String, System.Collections.Generic.List<int>> { ["a"] = new() };
	}
}`,
		);
		expect(found).toHaveLength(2);
	});

	it("reports one finding for a nested literal and calls it nested", async () => {
		const found = await scan(
			`class A {
	static readonly Dictionary<string, Dictionary<string, int[]>> k = new()
	{
		["a"] = new Dictionary<string, int[]> { ["x"] = new[] { 1 }, ["y"] = new[] { 2 } },
		["b"] = new Dictionary<string, int[]> { ["z"] = new[] { 3 } },
	};
}`,
		);
		expect(found).toHaveLength(1);
		expect(found[0].line).toBe(2);
		expect(found[0].message).toContain("2 string-literal keys");
		expect(found[0].message).toContain("nested");
	});

	it("calls array, list and tuple values positional", async () => {
		const found = await scan(
			`class A {
	void M() {
		var a = new Dictionary<string, int[]> { ["a"] = new[] { 1 } };
		var b = new Dictionary<string, List<int>> { ["a"] = new() };
		var c = new Dictionary<string, (int, int)> { ["a"] = (1, 2) };
	}
}`,
		);
		expect(found).toHaveLength(3);
		for (const diagnostic of found) expect(diagnostic.message).toContain("positional");
	});

	it("flags the return form at the creation line", async () => {
		const found = await scan(
			`class A {
	static Dictionary<string, int[]> M()
	{
		return new Dictionary<string, int[]>
		{
			["a"] = new[] { 1 },
		};
	}
}`,
		);
		expect(found).toHaveLength(1);
		expect(found[0].line).toBe(4);
	});

	it("does not flag empty dictionaries filled at runtime", async () => {
		const found = await scan(
			`class A {
	Dictionary<string, int[]> a = new();
	Dictionary<string, int[]> b = new(StringComparer.Ordinal);
	Dictionary<string, int[]> c = new Dictionary<string, int[]> { };
	Dictionary<string, int[]> d = new() { };
}`,
		);
		expect(found).toHaveLength(0);
	});

	it("does not flag non-string keys", async () => {
		const found = await scan(
			`class A {
	Dictionary<int, string[]> a = new() { [1] = new[] { "a" } };
	Dictionary<Kind, string[]> b = new() { [Kind.A] = new[] { "a" } };
	Dictionary<Type, string[]> c = new Dictionary<Type, string[]> { { typeof(int), new[] { "a" } } };
	Dictionary<char, string[]> d = new() { ['a'] = new[] { "a" } };
}`,
		);
		expect(found).toHaveLength(0);
	});

	it("does not flag string keys written as constants, nameof or variables", async () => {
		const found = await scan(
			`class A {
	const string K = "k";
	Dictionary<string, int[]> a = new() { [K] = null, [nameof(A)] = null, [Other.Name] = null };
	Dictionary<string, int[]> b = new() { { K, null }, { nameof(A), null } };
}`,
		);
		expect(found).toHaveLength(0);
	});

	it("is not fooled by braces and brackets inside string values", async () => {
		const found = await scan(
			`class A {
	Dictionary<string, string[]> a = new() { ["a"] = new[] { "}" }, ["b"] = new[] { "[\\"x\\"] = {" }, ["c"] = new[] { "{ \\"d\\", 1 }" } };
}`,
		);
		expect(found).toHaveLength(1);
		expect(found[0].message).toContain("3 string-literal keys");
	});

	it("does not count a literal that only appears inside a string value", async () => {
		const found = await scan(
			`class A {
	Dictionary<string, string[]> a = new() { [K] = new[] { "[\\"x\\"] = 1" }, [L] = new[] { "{ \\"y\\", 2 }" } };
}`,
		);
		expect(found).toHaveLength(0);
	});

	it("does not flag commented-out or documented literals", async () => {
		const found = await scan(
			`class A {
	// Dictionary<string, int[]> a = new() { ["a"] = null };
	/* var b = new Dictionary<string, int[]> { { "a", null } }; */
	/// <example>new Dictionary&lt;string, int[]&gt; { ["a"] = null }</example>
	string s = "new Dictionary<string, int[]> { [\\"a\\"] = null }";
}`,
		);
		expect(found).toHaveLength(0);
	});

	it("does not flag a string-to-string map on a local", async () => {
		const found = await scan(
			`class A { void M() { var environment = new Dictionary<string, string> { ["A"] = "0", ["B"] = "never" }; } }`,
		);
		expect(found).toHaveLength(0);
	});

	it("does not flag a string-to-enum table", async () => {
		const found = await scan(
			`class A {
	static readonly Dictionary<string, SomeEnum> Names = new(StringComparer.OrdinalIgnoreCase)
	{
		["scan"] = SomeEnum.Scan,
		["watch"] = SomeEnum.Watch,
	};
}`,
		);
		expect(found).toHaveLength(0);
	});

	it.each(["int", "string", "object", "Row", "Func<int>", "int?"])(
		"does not flag a %s value",
		async (valueType) => {
			const found = await scan(
				`class A {
	Dictionary<string, ${valueType}> a = new() { ["a"] = default };
	object b = new Dictionary<string, ${valueType}> { { "b", default } };
}`,
			);
			expect(found).toHaveLength(0);
		},
	);

	it.each([
		["Dictionary<string, int>", "nested"],
		["IReadOnlyDictionary<string, int>", "nested"],
		["int[]", "positional (arrays or tuples)"],
		["(int, string)", "positional (arrays or tuples)"],
		["List<int>", "positional (lists)"],
		["System.Collections.Generic.HashSet<int>", "positional (lists)"],
	])("flags a %s value on new and target-typed new()", async (valueType, description) => {
		const found = await scan(
			`class A {
	static readonly Dictionary<string, ${valueType}> k = new() { ["a"] = default };
	object b = new Dictionary<string, ${valueType}> { { "b", default } };
}`,
		);
		expect(found).toHaveLength(2);
		for (const diagnostic of found) expect(diagnostic.message).toContain(description);
	});

	it.each(["int[]?", "List<int>?", "Dictionary<string, int>?", "(int, int)?"])(
		"does not flag a nullable %s value",
		async (valueType) => {
			const found = await scan(
				`class A { Dictionary<string, ${valueType}> a = new() { ["a"] = default }; }`,
			);
			expect(found).toHaveLength(0);
		},
	);

	it("flags a structured literal nested inside a flat one", async () => {
		const found = await scan(
			`class A {
	object a = new Dictionary<string, object>
	{
		["a"] = new Dictionary<string, int[]> { ["x"] = new[] { 1 } },
	};
}`,
		);
		expect(found).toHaveLength(1);
		expect(found[0].line).toBe(4);
	});

	it("skips non-production paths", async () => {
		const found = await scan(
			`class A { Dictionary<string, int[]> a = new() { ["a"] = null }; }`,
			"fixtures/A.cs",
		);
		expect(found).toHaveLength(0);
	});
});
