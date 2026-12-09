import { describe, expect, it } from "vitest";
import {
	describeBuildFailureOutput,
	MAXIMUM_BUILD_FAILURE_DETAIL_LENGTH,
} from "../../src/engines/lint/build-failure-detail.js";

const JB_BANNER = [
	"JetBrains Inspect Code 2026.3.0.2",
	"Enabled solution-wide analysis according to Inspect Code command line Setting.",
	"Configuration: Debug, Platform: Any CPU",
].join("\r\n");

const FRAMEWORK_WARNING =
	"Warning: Target framework mismatching: unable to reference project Native (Windows,Version=v10.0.28000) from Managed (net10.0)";

const stackTrace = (frames: number): string[] =>
	Array.from({ length: frames }, (_, index) => `   at Microsoft.Build.Frame${index}.Execute()`);

describe("describeBuildFailureOutput", () => {
	// file-wizard 1099, cold start: jb's warning first, then its relay of the
	// targets file's Error task (no MSBuild category, jb's own spelling).
	it("leads with jb's build error relay when the native DLL is missing", () => {
		const missingDll =
			"[MsBuild] C:\\repo\\Directory.Build.targets (158,5)->(158,5) : Native.dll (Debug, x64) not found at C:\\repo\\external\\Lib\\Native\\x64\\Debug\\Native.dll. Build it first with VS MSBuild.";
		const detail = describeBuildFailureOutput({
			stdout: JB_BANNER,
			stderr: [FRAMEWORK_WARNING, missingDll].join("\r\n"),
		});
		expect(detail.startsWith(`errors: ${missingDll}`)).toBe(true);
		expect(detail).toContain("Target framework mismatching");
		expect(detail).toContain("stdout: JetBrains Inspect Code");
	});

	// file-wizard 1099, redirected profile: two warnings, then MSB4018 and its stack.
	it("leads with MSB4018 when the CL task crash follows long warnings", () => {
		const crash =
			'[MsBuild] C:\\VS\\MSBuild\\Microsoft\\VC\\v170\\Microsoft.CppCommon.targets (643,5)->(643,5)  MSB4018: The "CL" task failed unexpectedly.';
		const detail = describeBuildFailureOutput({
			stdout: JB_BANNER,
			stderr: [
				FRAMEWORK_WARNING,
				`Warning: The build imports are missing or incomplete for App (${"p".repeat(500)})`,
				crash,
				"System.IndexOutOfRangeException: Index was outside the bounds of the array.",
				...stackTrace(30),
			].join("\r\n"),
		});
		expect(detail.startsWith(`errors: ${crash}`)).toBe(true);
		expect(detail).toContain("Frame29.Execute()");
		expect(detail.length).toBeLessThanOrEqual(MAXIMUM_BUILD_FAILURE_DETAIL_LENGTH);
	});

	it("finds MSBuild-format errors on stderr while stdout holds only progress", () => {
		const error = "MSBUILD : error MSB1009: Project file does not exist.";
		const detail = describeBuildFailureOutput({
			stdout: "Loading solution\nAnalyzing project",
			stderr: `warning NU1903: Package has a known vulnerability\n${error}`,
		});
		expect(detail.startsWith(`errors: ${error}; stderr: `)).toBe(true);
		expect(detail).toContain("stdout: Loading solution");
	});

	it("lists each distinct error once, at most three, from both streams", () => {
		const errorLine = (code: number) => `App.csproj : error MSB${code}: failure ${code}`;
		const detail = describeBuildFailureOutput({
			stderr: [errorLine(1), errorLine(1), errorLine(2)].join("\n"),
			stdout: [errorLine(3), errorLine(4)].join("\n"),
		});
		expect(detail.split("; ")[0]).toBe(
			`errors: ${errorLine(1)} | ${errorLine(2)} | ${errorLine(3)}`,
		);
		expect(detail.indexOf(errorLine(4))).toBeGreaterThan(detail.indexOf("stdout"));
	});

	it.each([
		{ scenario: "stderr only", stdout: undefined },
		{ scenario: "with a stdout banner", stdout: JB_BANNER },
	])(
		"keeps the exception header and stack tail without a recognized error ($scenario)",
		({ stdout }) => {
			const exception =
				"System.MissingFieldException: Field not found: 'Microsoft.Build.Framework.BuildEventContext.ProjectContextId'.";
			const detail = describeBuildFailureOutput({
				stdout,
				stderr: [FRAMEWORK_WARNING, exception, ...stackTrace(30)].join("\r\n"),
			});
			expect(detail).not.toContain("errors:");
			expect(detail).toContain(exception);
			expect(detail).toContain("Frame29.Execute()");
			expect(detail.length).toBeLessThanOrEqual(MAXIMUM_BUILD_FAILURE_DETAIL_LENGTH);
		},
	);

	it("stays bounded for very long output with very long error lines", () => {
		const longError = (index: number) =>
			`C:\\${"d".repeat(5000)}\\F${index}.cs(1,1): error CS${index}: ${"m".repeat(5000)}`;
		const detail = describeBuildFailureOutput({
			stderr: [longError(1), longError(2), longError(3), longError(4), "z".repeat(100_000)].join(
				"\n",
			),
			stdout: "y".repeat(100_000),
		});
		expect(detail.length).toBeLessThanOrEqual(MAXIMUM_BUILD_FAILURE_DETAIL_LENGTH);
		expect(detail).toContain("[truncated");
		expect(detail).toContain("stderr (last 300 of");
		expect(detail).toContain("stdout (last 300 of");
	});

	it("returns short output verbatim and says when there is none", () => {
		expect(describeBuildFailureOutput({ stderr: " boom: MissingFieldException\n" })).toBe(
			"boom: MissingFieldException",
		);
		expect(describeBuildFailureOutput({ stdout: "", stderr: "  " })).toBe("no output");
	});
});
