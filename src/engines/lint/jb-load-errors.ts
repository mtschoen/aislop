// jb can finish with a complete-looking report after an analyzer failed to
// load, leaving an unreliable inspection. These three spellings in its output
// mark such a run; matching is exact substring, never a pattern. LoggerException
// is not one of them: jb wraps every internal error it logs, including a
// built-in inspection that crashed on one node, so a real load failure is
// recognised by its Roslyn error or assembly spelling alongside it.
const ANALYZER_LOAD_SPELLINGS = [
	"Roslyn error",
	"AssemblyLoading",
	"ReflectionTypeLoadException",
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
