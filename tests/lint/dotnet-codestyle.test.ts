import path from "node:path";
import { describe, expect, it } from "vitest";
import { parseRoslynatorXml } from "../../src/engines/lint/dotnet.js";
import {
	codeStyleDirectory,
	codeStyleSeverity,
	parseSdkList,
} from "../../src/engines/lint/dotnet-codestyle.js";

const report = (...diagnostics: [id: string, severity: string][]): string =>
	[
		"<Roslynator><CodeAnalysis><Projects><Project><Diagnostics>",
		...diagnostics.map(([id, severity], index) =>
			[
				`<Diagnostic Id="${id}">`,
				`<Severity>${severity}</Severity>`,
				`<Message>${id} message</Message>`,
				"<FilePath>/repo/Packages/com.example/Editor/Scanner.cs</FilePath>",
				`<Location Line="${index + 10}" Character="13" />`,
				"</Diagnostic>",
			].join(""),
		),
		"</Diagnostics></Project></Projects></CodeAnalysis></Roslynator>",
	].join("");

describe("parseSdkList", () => {
	it("maps each SDK version to its directory", () => {
		const sdks = parseSdkList(
			"10.0.401 [/usr/local/share/dotnet/sdk]\n10.0.405 [/Users/dev/.dotnet/sdk]\n",
		);
		expect(sdks.get("10.0.405")).toBe("/Users/dev/.dotnet/sdk");
		expect(sdks.size).toBe(2);
	});

	it("handles Windows line endings and paths with spaces", () => {
		const sdks = parseSdkList("8.0.100 [C:\\Program Files\\dotnet\\sdk]\r\n");
		expect(sdks.get("8.0.100")).toBe("C:\\Program Files\\dotnet\\sdk");
	});
});

describe("codeStyleDirectory", () => {
	it("points at the SDK's C# code-style analyzers", () => {
		expect(codeStyleDirectory("/sdk", "10.0.405")).toBe(
			path.join("/sdk", "10.0.405", "Sdks", "Microsoft.NET.Sdk", "codestyle", "cs"),
		);
	});
});

describe("codeStyleSeverity", () => {
	it("keeps severities at or above the floor", () => {
		expect(codeStyleSeverity("Warning", "warning")).toBe("warning");
		expect(codeStyleSeverity("Error", "warning")).toBe("error");
		expect(codeStyleSeverity("Info", "info")).toBe("info");
	});

	it("drops severities below the floor and hidden diagnostics", () => {
		expect(codeStyleSeverity("Info", "warning")).toBeNull();
		expect(codeStyleSeverity("Hidden", "info")).toBeNull();
	});
});

describe("parseRoslynatorXml code-style floor", () => {
	const xml = report(["IDE0007", "Warning"], ["IDE0090", "Info"], ["CA1822", "Warning"]);

	it("reports no IDE diagnostics without a floor", () => {
		expect(parseRoslynatorXml(xml, "/repo")).toEqual([]);
	});

	it("reports IDE diagnostics at the severity .editorconfig gives them", () => {
		const diags = parseRoslynatorXml(xml, "/repo", "warning");
		expect(diags.map((d) => [d.rule, d.severity])).toEqual([["dotnet/IDE0007", "warning"]]);
		expect(diags[0].filePath).toBe("Packages/com.example/Editor/Scanner.cs");
	});

	it("includes suggestion-level rules when the floor is info", () => {
		const diags = parseRoslynatorXml(xml, "/repo", "info");
		expect(diags.map((d) => d.rule)).toEqual(["dotnet/IDE0007", "dotnet/IDE0090"]);
	});

	it("never widens to non-IDE analyzer IDs outside the curated set", () => {
		const diags = parseRoslynatorXml(xml, "/repo", "info");
		expect(diags.some((d) => d.rule === "dotnet/CA1822")).toBe(false);
	});
});

describe("parseRoslynatorXml hidden diagnostics", () => {
	it("drops curated IDs that .editorconfig demotes to hidden", () => {
		expect(parseRoslynatorXml(report(["CS0219", "Hidden"]), "/repo", "info")).toEqual([]);
	});

	it("keeps curated IDs at their usual warning severity", () => {
		const diags = parseRoslynatorXml(report(["CS0219", "Info"]), "/repo");
		expect(diags.map((d) => [d.rule, d.severity])).toEqual([["dotnet/CS0219", "warning"]]);
	});
});
