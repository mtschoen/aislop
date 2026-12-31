import { describe, expect, it } from "vitest";
import {
	findCaseOnlyMatches,
	findUnmatchedPatterns,
	projectNameInScope,
} from "../../src/engines/lint/jb-scope.js";

const PROJECTS = [
	{ name: "Agents.Core", basename: "Agents.Core", relativePath: "Agents.Core/Agents.Core.csproj" },
	{ name: "Sessions", basename: "AgentSessionsCLI", relativePath: "Cli/AgentSessionsCLI.csproj" },
	{ name: "RenamedDisplay", basename: "Worker", relativePath: "Src/Worker.csproj" },
];

// Every row was observed with jb 2026.3.0.2 on Windows.
describe("projectNameInScope", () => {
	it.each([
		["Agents.Core", "Agents*", true],
		["AgentSessionsCLI", "Agents*", false],
		["Agents.Core", "agents.core*", false],
		["AgentSessionsCLI", "*CLI", true],
		["AgentSessionsCLI", "*cli", false],
		["AgentSessionsCLI", "*Sessions*", true],
		["AgentSessionsCLI", "*sessions*", false],
		["AgentSessionsCLI", "agentsessionscli", true],
		["Agents.Core", "AGENTS.CORE", true],
		["AgentSessionsCLI", "Agents.Core*;agentsessionscli", true],
		["Agents.Core", "Agents?Core", false],
		["AgentSessionsCLI", "AgentSessionsCL?", false],
		["AgentSessionsCLI", "Agents.Core; AgentSessionsCLI", false],
		["AgentsXCore", "Agents.Core*", false],
		["Agents.Core", undefined, true],
	])("%s under %s is %s", (name, scope, expected) => {
		expect(projectNameInScope(name, scope)).toBe(expected);
	});
});

describe("findCaseOnlyMatches", () => {
	it.each(["Agents*", "Agents*;Sessions"])("suggests a basename correction for %s", (scope) => {
		expect(findCaseOnlyMatches(PROJECTS, scope)).toEqual([
			{ project: PROJECTS[1], pattern: "Agents*", spelling: "AgentS*" },
		]);
	});

	it("keeps every wildcard of the pattern in the spelling", () => {
		expect(findCaseOnlyMatches(PROJECTS, "*sessions*cli")).toEqual([
			{ project: PROJECTS[1], pattern: "*sessions*cli", spelling: "*Sessions*CLI" },
		]);
	});

	it.each([
		["another pattern selects the project", "Agents*;AgentSessionsCLI"],
		["the pattern matches only the display-name prefix Sessions", "sess*"],
		["the pattern matches only the display-name prefix RenamedDisplay", "renamed*"],
		["nothing differs in case", "Agents.*"],
		["the scope is unset", undefined],
	])("reports nothing when %s", (_label, scope) => {
		expect(findCaseOnlyMatches(PROJECTS, scope)).toEqual([]);
	});
});

describe("findUnmatchedPatterns", () => {
	it("lists the patterns that match no project in any case", () => {
		expect(
			findUnmatchedPatterns(
				PROJECTS,
				"Typo*;Agents.Core;agents*;Agents?Core;Sessions;RenamedDisplay;Renamed*;;Nope",
			),
		).toEqual(["Typo*", "Agents?Core", "Sessions", "RenamedDisplay", "Renamed*", "Nope"]);
	});

	it("lists nothing without a scope", () => {
		expect(findUnmatchedPatterns(PROJECTS, undefined)).toEqual([]);
	});
});
