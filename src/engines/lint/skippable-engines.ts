import type { AislopConfig } from "../../config/index.js";

/**
 * Lint sub-engines a single run can skip. Each name is the config path that
 * switches the same pass off, so a reader of a report can map a name to the
 * setting it overrides.
 */
export const SKIPPABLE_ENGINES = [
	"lint.csharp.jb",
	"lint.cpp.jb",
	"lint.csharp.roslynator",
] as const;

export type SkippableEngine = (typeof SKIPPABLE_ENGINES)[number];

const isSkippableEngine = (name: string): name is SkippableEngine =>
	(SKIPPABLE_ENGINES as readonly string[]).includes(name);

/**
 * Commander accumulator for `--skip-engine`: accepts comma-separated and
 * repeated values, rejects empty lists and names outside the known list.
 */
export const parseSkipEngines = (value: string, previous: string[] = []): string[] => {
	const names = value
		.split(",")
		.map((name) => name.trim())
		.filter(Boolean);
	if (names.length === 0) {
		throw new Error("No engines specified for --skip-engine.");
	}
	const unknown = names.filter((name) => !isSkippableEngine(name));
	if (unknown.length > 0) {
		throw new Error(
			`Unknown engine ${unknown.map((name) => `"${name}"`).join(", ")} for --skip-engine. Known engines: ${SKIPPABLE_ENGINES.join(", ")}.`,
		);
	}
	return [...previous, ...names];
};

/** Sorted, de-duplicated names so the same request always yields the same report. */
export const normalizeSkippedEngines = (names: readonly string[] | undefined): SkippableEngine[] =>
	[...new Set((names ?? []).filter(isSkippableEngine))].sort();

/** In-memory copy of the configuration with the requested passes switched off. */
export const applySkippedEngines = (
	config: AislopConfig,
	skipped: readonly SkippableEngine[],
): AislopConfig => {
	if (skipped.length === 0) return config;
	const has = (name: SkippableEngine) => skipped.includes(name);
	return {
		...config,
		lint: {
			...config.lint,
			csharp: {
				...config.lint.csharp,
				...(has("lint.csharp.jb") ? { jb: false } : {}),
				...(has("lint.csharp.roslynator") ? { roslynator: false } : {}),
			},
			cpp: {
				...config.lint.cpp,
				...(has("lint.cpp.jb") ? { jb: false } : {}),
			},
		},
	};
};
