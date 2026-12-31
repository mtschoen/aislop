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

// Rows match jb 2026.3.x behavior, except AgentsXCore under Agents.Core*:
// aislop escapes regex metacharacters like '.' as literals instead of running raw regexes.
describe("projectNameInScope", () => {
	it.each([
		["Agents.Core", "Agents*", true],
		["AgentSessionsCLI", "Agents*", false],
		["Agents.Core", "agents.core*", false],
		["AgentSessionsCLI", "*CLI", true],
		["AgentSessionsCLI", "*cli", false],
		["AgentSessionsCLI", "*Sessions*", true],
		["AgentSessionsCLI", "*sessions*", false],
		["AgentSessionsCLI", "Sess*", true],
		["AgentSessionsCLI", "*Sess", true],
		["AgentSessionsCLI", "sess*", false],
		["AgentSessionsCLI", "*sess", false],
		["AgentSessionsCLI", "gent*CL", true],
		["AgentSessionsCLI", "gent*cl", false],
		["AgentSessionsCLI", "Agents.Core*;Sess*", true],
		["AgentSessionsCLI", "Agents.Core; Sess*", false],
		["AgentSessionsCLI", "*", true],
		["MyFile", "ile*", true],
		["MyFile", "*My", true],
		["AgentSessionsCLI", "Sess", false],
		["MyFile", "My", false],
		["MyFile", "File", false],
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

	it.each([
		["*sessions*cli", "*Sessions*CLI"],
		["sess*", "Sess*"],
		["*sess", "*Sess"],
		["gent*cl", "gent*CL"],
	])("keeps every wildcard of %s in the spelling %s", (pattern, spelling) => {
		expect(findCaseOnlyMatches(PROJECTS, pattern)).toEqual([
			{ project: PROJECTS[1], pattern, spelling },
		]);
	});

	it.each([
		["another pattern selects the project", "Agents*;AgentSessionsCLI"],
		["a wildcard fragment selects the project", "Agents*;Sess*"],
		["a plain-name fragment misses the full basename", "Sess"],
		["a plain display name misses the basename", "Sessions"],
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
				"Typo*;Agents.Core;agents*;Sess*;*Sess;gent*CL;sess*;Sess;Work; Sess*;Agents?Core;Sessions;RenamedDisplay;Renamed*;;Nope",
			),
		).toEqual([
			"Typo*",
			"Sess",
			"Work",
			" Sess*",
			"Agents?Core",
			"Sessions",
			"RenamedDisplay",
			"Renamed*",
			"Nope",
		]);
	});

	it("lists nothing without a scope", () => {
		expect(findUnmatchedPatterns(PROJECTS, undefined)).toEqual([]);
	});
});
