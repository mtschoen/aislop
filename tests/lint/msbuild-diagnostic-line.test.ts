import { describe, expect, it } from "vitest";
import { parseMsbuildDiagnosticLine } from "../../src/engines/lint/msbuild-diagnostic-line.js";

describe("parseMsbuildDiagnosticLine", () => {
	// The four lines Microsoft's format documentation lists as recognized.
	it.each([
		[
			"Main.cs(17,20): warning CS0168: The variable 'x' is declared but never used",
			{
				origin: "Main.cs(17,20)",
				subcategory: "",
				category: "warning",
				code: "CS0168",
				text: "The variable 'x' is declared but never used",
			},
		],
		[
			"C:\\dir1\\strings.resx(2) : error BC30188: Declaration expected.",
			{
				origin: "C:\\dir1\\strings.resx(2)",
				subcategory: "",
				category: "error",
				code: "BC30188",
				text: "Declaration expected.",
			},
		],
		[
			"cl : Command line warning D4024 : unrecognized source file type 'file1.cs'",
			{
				origin: "cl",
				subcategory: "Command line",
				category: "warning",
				code: "D4024",
				text: "unrecognized source file type 'file1.cs'",
			},
		],
		[
			"error CS0006: Metadata file 'System.dll' could not be found.",
			{
				origin: "",
				subcategory: "",
				category: "error",
				code: "CS0006",
				text: "Metadata file 'System.dll' could not be found.",
			},
		],
	])("reads the documented example %s", (line, expected) => {
		expect(parseMsbuildDiagnosticLine(line)).toEqual(expected);
	});

	it("reads an MSBUILD origin, a project suffix and a colon inside the text", () => {
		expect(
			parseMsbuildDiagnosticLine(
				"MSBUILD : error MSB1009: Project file does not exist: C:\\repo\\App.sln [C:\\repo\\App.sln]",
			),
		).toEqual({
			origin: "MSBUILD",
			subcategory: "",
			category: "error",
			code: "MSB1009",
			text: "Project file does not exist: C:\\repo\\App.sln [C:\\repo\\App.sln]",
		});
	});

	it("reads an Error task without a code, as a targets file emits it", () => {
		expect(
			parseMsbuildDiagnosticLine(
				"C:\\repo\\Directory.Build.targets(159,5): error : Native.dll (Debug, x64) not found.",
			),
		).toMatchObject({ category: "error", code: "", text: "Native.dll (Debug, x64) not found." });
	});

	it("accepts the console logger's indentation and node prefix, in any category case", () => {
		expect(
			parseMsbuildDiagnosticLine("  12>/src/App.cs(3,1): ERROR CS1002: ; expected"),
		).toMatchObject({ origin: "/src/App.cs(3,1)", category: "error", code: "CS1002" });
	});

	it("reads jb's own warning line as a blank-origin warning, never an error", () => {
		expect(
			parseMsbuildDiagnosticLine(
				"Warning: Target framework mismatching: unable to reference project",
			),
		).toMatchObject({ origin: "", category: "warning", code: "" });
	});

	it.each([
		"Build FAILED.",
		"    0 Error(s)",
		"Time Elapsed 00:00:12.34",
		"[MsBuild] C:\\repo\\Directory.Build.targets (158,5)->(158,5) : Native.dll not found.",
		"System.IndexOutOfRangeException: Index was outside the bounds of the array.",
		"",
	])("rejects a line outside the grammar: %s", (line) => {
		expect(parseMsbuildDiagnosticLine(line)).toBeNull();
	});
});
