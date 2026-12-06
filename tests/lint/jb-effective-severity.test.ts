import fs from "node:fs";
import { describe, expect, it } from "vitest";
import { type JbSeverity, parseJbXml } from "../../src/engines/lint/jb.js";
import { resolveBundledJbSettings } from "../../src/utils/tooling.js";

const options = (severityFloor: JbSeverity = "WARNING") => ({
	csharp: { excludeTypes: new Set<string>(), severityFloor },
	cpp: { excludeTypes: new Set<string>(), severityFloor: "WARNING" as const },
});

const report = (issues: string): string => `<?xml version="1.0" encoding="utf-8"?>
<Report ToolsVersion="2026.2">
  <IssueTypes>
    <IssueType Id="UseCollectionExpression" Description="Use collection expression syntax" Severity="SUGGESTION" />
    <IssueType Id="SuggestVarOrType_BuiltInTypes" Description="var style" Severity="HINT" />
    <IssueType Id="ConvertToConstant.Local" Description="constant" Severity="HINT" />
    <IssueType Id="RedundantUsingDirective" Description="using" Severity="WARNING" />
  </IssueTypes>
  <Issues>
    <Project Name="App">
${issues}
    </Project>
  </Issues>
</Report>`;

const issue = (typeId: string, severity?: string): string =>
	`      <Issue TypeId="${typeId}" File="src\A.cs" Offset="0-1" Line="4" ${
		severity ? `Severity="${severity}" ` : ""
	}Message="m" />`;

describe("parseJbXml effective severity", () => {
	it("reports an issue whose own Severity is above its type default and the floor", () => {
		const xml = report(issue("UseCollectionExpression", "WARNING"));
		const diagnostics = parseJbXml(xml, "/repo", options());
		expect(diagnostics.map((diagnostic) => diagnostic.rule)).toEqual([
			"jb/UseCollectionExpression",
		]);
		expect(diagnostics[0]?.severity).toBe("warning");
	});

	it("drops an issue whose own Severity is below the floor despite a type default at it", () => {
		const xml = report(issue("RedundantUsingDirective", "HINT"));
		expect(parseJbXml(xml, "/repo", options())).toEqual([]);
	});

	it("falls back to the type default when the issue carries no Severity", () => {
		const xml = report(
			[issue("UseCollectionExpression"), issue("RedundantUsingDirective")].join("\n"),
		);
		const diagnostics = parseJbXml(xml, "/repo", options());
		expect(diagnostics.map((diagnostic) => diagnostic.rule)).toEqual([
			"jb/RedundantUsingDirective",
		]);
	});

	it("maps an ERROR issue Severity on a HINT type to a warning diagnostic", () => {
		const xml = report(issue("ConvertToConstant.Local", "ERROR"));
		const diagnostics = parseJbXml(xml, "/repo", options());
		expect(diagnostics).toHaveLength(1);
		expect(diagnostics[0]?.severity).toBe("warning");
	});

	it("reports a promoted and an unpromoted issue of one type independently", () => {
		const xml = report(
			[
				issue("SuggestVarOrType_BuiltInTypes", "WARNING"),
				issue("SuggestVarOrType_BuiltInTypes"),
			].join("\n"),
		);
		expect(parseJbXml(xml, "/repo", options())).toHaveLength(1);
		expect(parseJbXml(xml, "/repo", options("HINT"))).toHaveLength(2);
	});
});

describe("bundled jb settings and InconsistentNaming", () => {
	it("does not hide InconsistentNaming, leaving the choice to jbExcludeTypes", () => {
		const settingsPath = resolveBundledJbSettings();
		expect(settingsPath).not.toBeNull();
		expect(fs.readFileSync(settingsPath as string, "utf-8")).not.toContain("InconsistentNaming");
	});

	it("reports InconsistentNaming when jbExcludeTypes is empty and drops it when listed", () => {
		const xml = report(issue("InconsistentNaming", "WARNING"));
		expect(parseJbXml(xml, "/repo", options())).toHaveLength(1);
		const excluding = options();
		excluding.csharp.excludeTypes = new Set(["InconsistentNaming"]);
		expect(parseJbXml(xml, "/repo", excluding)).toEqual([]);
	});
});
