import { detectSourceLanguages } from "../../utils/discover.js";
import { toProjectPath } from "../../utils/source-file-policy.js";
import type { Diagnostic, Engine, EngineContext, EngineFailure, EngineResult } from "../types.js";
import { checkComplexity } from "./complexity.js";
import { detectDuplicateBlocks } from "./duplicate-block.js";
import { runKnip } from "./knip.js";
import { detectRepeatedChainedCalls } from "./repeated-chained-call.js";

const hasJavaScriptOrTypeScript = (languages: readonly string[]): boolean =>
	languages.includes("typescript") || languages.includes("javascript");

const isJavaScriptManifest = (relativePath: string): boolean =>
	relativePath === "package.json" || relativePath.endsWith("/package.json");

const selectKnipPromise = (context: EngineContext): Promise<Diagnostic[]> | null => {
	if (context.config.allowProjectLocalTools === false) return null;
	if (context.dependencyAuditScope !== "files" && !context.restrictKnipToSelectedFiles) {
		return hasJavaScriptOrTypeScript(context.languages) ? runKnip(context.rootDirectory) : null;
	}
	const selectedPaths = new Set(
		[
			...(context.files ?? []),
			...(context.testFiles ?? []),
			...(context.dependencyAuditFiles ?? []),
		].map((filePath) => toProjectPath(context.rootDirectory, filePath)),
	);
	const normalizedPaths = [...selectedPaths];
	const hasEligibleSelection =
		hasJavaScriptOrTypeScript(detectSourceLanguages(normalizedPaths)) ||
		normalizedPaths.some(isJavaScriptManifest);
	if (!hasEligibleSelection) return null;
	return runKnip(context.rootDirectory).then((knipDiagnostics) =>
		knipDiagnostics.filter((diagnostic) => selectedPaths.has(diagnostic.filePath)),
	);
};

export const codeQualityEngine: Engine = {
	name: "code-quality",

	async run(context: EngineContext): Promise<EngineResult> {
		const diagnostics: Diagnostic[] = [];

		const promises: Promise<Diagnostic[]>[] = [];
		const checkNames: string[] = [];

		const knipPromise = selectKnipPromise(context);
		if (knipPromise) {
			checkNames.push("knip");
			promises.push(knipPromise);
		}

		checkNames.push("complexity", "repeated-chained-call", "duplicate-block");
		promises.push(checkComplexity(context));
		promises.push(detectRepeatedChainedCalls(context));
		promises.push(detectDuplicateBlocks(context));

		// A check that throws did not run: report it so the scan is marked
		// incomplete instead of quietly scoring as if the check had passed.
		const failures: EngineFailure[] = [];
		const results = await Promise.allSettled(promises);
		results.forEach((result, index) => {
			if (result.status === "fulfilled") {
				diagnostics.push(...result.value);
				return;
			}
			const reason = result.reason instanceof Error ? result.reason.message : String(result.reason);
			failures.push({ tool: `code-quality ${checkNames[index]}`, target: ".", reason });
		});

		return {
			engine: "code-quality",
			diagnostics,
			elapsed: 0,
			skipped: false,
			...(failures.length > 0 ? { failures, failed: true } : {}),
		};
	},
};
