import fs from "node:fs";
import path from "node:path";
import { toPosix } from "../../utils/paths.js";
import { runSubprocess } from "../../utils/subprocess.js";
import type { Diagnostic, Severity } from "../types.js";

// The .NET SDK ships its IDE code-style analyzers (IDE0007 "use var", IDE1006
// naming, ...) beside the compiler rather than as a NuGet package, so a project
// only runs them when its own build sets EnforceCodeStyleInBuild. Handing them
// to roslynator makes the rules a repository configures in .editorconfig report
// for every project, including generated ones (Unity) whose build aislop does
// not control. The severity each diagnostic carries is the one .editorconfig
// assigns, so the repository decides what blocks.
const CODE_STYLE_ASSEMBLIES = [
	"Microsoft.CodeAnalysis.CodeStyle.dll",
	"Microsoft.CodeAnalysis.CSharp.CodeStyle.dll",
];

// `dotnet --list-sdks` prints one "<version> [<sdks directory>]" line per SDK.
export const parseSdkList = (output: string): Map<string, string> => {
	const sdks = new Map<string, string>();
	for (const line of output.split(/\r?\n/)) {
		const match = /^(\S+)\s+\[(.+)\]\s*$/.exec(line.trim());
		if (match) sdks.set(match[1], match[2]);
	}
	return sdks;
};

export const codeStyleDirectory = (sdksDirectory: string, version: string): string =>
	path.join(sdksDirectory, version, "Sdks", "Microsoft.NET.Sdk", "codestyle", "cs");

export interface CodeStyleResolution {
	assemblies: string[];
	/** Why no assemblies were found, for the notice. */
	reason?: string;
}

// The SDK `dotnet` resolves from the scan root (global.json applies), so the
// analyzers match the compiler that repository builds with.
export const resolveSdkCodeStyleAssemblies = async (
	rootDirectory: string,
): Promise<CodeStyleResolution> => {
	let version: string;
	let list: string;
	try {
		const [versionResult, listResult] = await Promise.all([
			runSubprocess("dotnet", ["--version"], { cwd: rootDirectory, timeout: 30000 }),
			runSubprocess("dotnet", ["--list-sdks"], { cwd: rootDirectory, timeout: 30000 }),
		]);
		version = versionResult.stdout.trim();
		list = listResult.stdout;
	} catch (error) {
		return { assemblies: [], reason: `could not query the .NET SDK: ${String(error)}` };
	}
	const sdksDirectory = parseSdkList(list).get(version);
	if (!sdksDirectory) {
		return { assemblies: [], reason: `active SDK "${version}" is not in dotnet --list-sdks` };
	}
	const directory = codeStyleDirectory(sdksDirectory, version);
	const assemblies = CODE_STYLE_ASSEMBLIES.map((name) => path.join(directory, name));
	return assemblies.every((assembly) => fs.existsSync(assembly))
		? { assemblies }
		: { assemblies: [], reason: `no code-style analyzers under ${toPosix(directory)}` };
};

export const codeStyleUnavailableNotice = (reason: string): Diagnostic => ({
	filePath: ".aislop/config.yaml",
	engine: "lint",
	rule: "dotnet/codestyle-unavailable",
	severity: "info",
	message: `lint.csharp.codeStyle is on but .editorconfig IDE rules were not checked: ${reason}`,
	help: "Install a .NET SDK (6 or later ships Sdks/Microsoft.NET.Sdk/codestyle), or set lint.csharp.codeStyle: false.",
	line: 0,
	column: 0,
	category: "C# Lint",
	fixable: false,
});

const SEVERITY_RANK: Record<Severity, number> = { info: 0, warning: 1, error: 2 };

// roslynator writes Hidden, Info, Warning or Error; Hidden never reports.
export const codeStyleSeverity = (raw: string, floor: Severity): Severity | null => {
	const severity = raw.trim().toLowerCase();
	if (severity !== "info" && severity !== "warning" && severity !== "error") return null;
	return SEVERITY_RANK[severity] >= SEVERITY_RANK[floor] ? severity : null;
};
