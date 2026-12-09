// jb can finish with a complete-looking report after an analyzer or logger
// failed to load, leaving an unreliable inspection. These four spellings in its
// output mark such a run; matching is exact substring, never a pattern.
const ANALYZER_LOAD_SPELLINGS = [
	"Roslyn error",
	"AssemblyLoading",
	"ReflectionTypeLoadException",
	"LoggerException",
] as const;

export const findAnalyzerLoadError = (...outputs: Array<string | undefined>): string | null => {
	for (const output of outputs) {
		if (!output) continue;
		for (const spelling of ANALYZER_LOAD_SPELLINGS) {
			if (output.includes(spelling)) return spelling;
		}
	}
	return null;
};
