import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { projectRelativePosix } from "../../utils/paths.js";
import { runSubprocess } from "../../utils/subprocess.js";
import { resolveBundledAnalyzerAssemblies, resolveToolBinary } from "../../utils/tooling.js";
import { findDotnetTargets, projectsSkippedNotice } from "../dotnet-targets.js";
import type { Diagnostic, EngineContext, Severity } from "../types.js";
import {
	codeStyleSeverity,
	codeStyleUnavailableNotice,
	resolveSdkCodeStyleAssemblies,
} from "./dotnet-codestyle.js";
import { resolveCsharpLintConfig } from "./jb.js";
import { decodeEntities } from "./xml-entities.js";

// Diagnostic IDs from the bundled analyzers that map onto aislop's AI-slop thesis.
const RELEVANT_IDS = new Set([
	"AsyncFixer01",
	"AsyncFixer02",
	"AsyncFixer03", // async misuse / sync-over-async
	"MA0040",
	"MA0042",
	"MA0045", // Meziantou async/Task best practices
	"CS0219",
	"CS0162", // unused/unreachable
	"IDISP001", // IDisposableAnalyzers: a created IDisposable is never disposed (resource leak)
]);

interface ParsedDiagnostic {
	id: string;
	severity: string;
	message: string;
	filePath: string;
	line: number;
	column: number;
}

// Defensive regex parse (no XML dependency). Matches each <Diagnostic Id="..."> ... </Diagnostic>.
// Summary-section entries have no <FilePath> and are skipped.
const extractDiagnostics = (xml: string): ParsedDiagnostic[] => {
	const result: ParsedDiagnostic[] = [];
	const blockRe = /<Diagnostic\b[^>]*\bId="([^"]+)"[\s\S]*?<\/Diagnostic>/g;
	let block = blockRe.exec(xml);
	while (block !== null) {
		const id = block[1];
		const body = block[0];
		const severity = /<Severity>([\s\S]*?)<\/Severity>/.exec(body)?.[1] ?? "";
		const message = /<Message>([\s\S]*?)<\/Message>/.exec(body)?.[1] ?? "";
		const filePath = /<FilePath>([\s\S]*?)<\/FilePath>/.exec(body)?.[1] ?? "";
		const location = /<Location\b[^>]*\bLine="(\d+)"[^>]*\bCharacter="(\d+)"/.exec(body);
		block = blockRe.exec(xml);
		if (!filePath) continue;
		result.push({
			id,
			severity: severity.trim(),
			message: decodeEntities(message.trim()),
			filePath: decodeEntities(filePath.trim()),
			line: location ? Number(location[1]) : 1,
			column: location ? Number(location[2]) : 1,
		});
	}
	return result;
};

// The curated analyzer IDs always report as warnings. With a code-style floor,
// IDE diagnostics also report at the severity .editorconfig gives them.
// A diagnostic .editorconfig demotes to hidden never reports.
const reportedSeverity = (
	d: ParsedDiagnostic,
	codeStyleFloor: Severity | null,
): Severity | null => {
	if (d.severity.toLowerCase() === "hidden") return null;
	if (RELEVANT_IDS.has(d.id)) return "warning";
	if (codeStyleFloor && d.id.startsWith("IDE"))
		return codeStyleSeverity(d.severity, codeStyleFloor);
	return null;
};

export const parseRoslynatorXml = (
	xml: string,
	rootDirectory: string,
	codeStyleFloor: Severity | null = null,
): Diagnostic[] => {
	let parsed: ParsedDiagnostic[];
	try {
		parsed = extractDiagnostics(xml);
	} catch {
		return [];
	}
	return parsed.flatMap((d) => {
		const severity = reportedSeverity(d, codeStyleFloor);
		if (!severity) return [];
		return [
			{
				filePath: projectRelativePosix(rootDirectory, d.filePath),
				engine: "lint" as const,
				rule: `dotnet/${d.id}`,
				severity,
				message: d.message,
				help: "",
				line: d.line,
				column: d.column,
				category: "C# Lint",
				fixable: false,
			},
		];
	});
};

const analyzeTarget = async (
	context: EngineContext,
	roslynator: string,
	analyzerAssemblies: string[],
	codeStyleFloor: Severity | null,
	target: string,
): Promise<Diagnostic[]> => {
	const outputDirectory = fs.mkdtempSync(path.join(os.tmpdir(), "aislop-roslynator-"));
	const outputPath = path.join(outputDirectory, "report.xml");
	try {
		const analyzeArgs = ["analyze", target, "--output", outputPath];
		if (analyzerAssemblies.length > 0) {
			analyzeArgs.push("--analyzer-assemblies", ...analyzerAssemblies);
		}
		// roslynator's --severity-level compares each analyzer's default severity,
		// and most IDE rules default to hidden: without this, a rule .editorconfig
		// raises to warning is never written. The report carries the effective
		// severity, which parseRoslynatorXml filters against the floor.
		if (codeStyleFloor) analyzeArgs.push("--severity-level", "hidden");
		// Parse whatever output is produced: roslynator's exit code varies with the
		// highest diagnostic severity, so the written XML (not the code) is the signal.
		await runSubprocess(roslynator, analyzeArgs, {
			cwd: context.rootDirectory,
			timeout: 180000,
		});
		const xml = fs.readFileSync(outputPath, "utf-8");
		return parseRoslynatorXml(xml, context.rootDirectory, codeStyleFloor);
	} catch {
		return [];
	} finally {
		fs.rmSync(outputDirectory, { recursive: true, force: true });
	}
};

export const runDotnetLint = async (context: EngineContext): Promise<Diagnostic[]> => {
	const selection = findDotnetTargets(context);
	const notice = projectsSkippedNotice(selection, context.rootDirectory);
	if (selection.targets.length === 0) return notice;
	const roslynator = resolveToolBinary("roslynator");
	const csharp = resolveCsharpLintConfig(context);
	// Bundled analyzers extend coverage to projects that don't reference them;
	// when none are bundled, roslynator still runs the project's own analyzers.
	const analyzerAssemblies = resolveBundledAnalyzerAssemblies();
	let codeStyleFloor: Severity | null = null;
	if (csharp.codeStyle) {
		const codeStyle = await resolveSdkCodeStyleAssemblies(context.rootDirectory);
		if (codeStyle.assemblies.length > 0) {
			analyzerAssemblies.push(...codeStyle.assemblies);
			codeStyleFloor = csharp.codeStyleSeverityFloor;
		} else {
			notice.push(codeStyleUnavailableNotice(codeStyle.reason ?? "unknown"));
		}
	}
	const diagnostics: Diagnostic[] = [];
	for (const target of selection.targets) {
		diagnostics.push(
			...(await analyzeTarget(context, roslynator, analyzerAssemblies, codeStyleFloor, target)),
		);
	}
	return [...diagnostics, ...notice];
};
