import type { SolutionProject } from "../solution-projects.js";

// jb's --project is a ';'-separated list of patterns over project names. Observed
// with jb 2026.3.0.2 on Windows: '*' matches any run and makes the whole pattern
// case-sensitive, a pattern without '*' is a project name in any case, '?' is an
// ordinary character, and spaces around a pattern count.

type NamedProject = Pick<SolutionProject, "name" | "basename" | "relativePath">;

export interface CaseOnlyMatch<Project extends NamedProject = NamedProject> {
	project: Project;
	pattern: string;
	/** The pattern with its literal parts cased like the project name. */
	spelling: string;
}

const splitPatterns = (projectScope: string | undefined): string[] =>
	(projectScope ?? "").split(";").filter((pattern) => pattern.length > 0);

const escapeRegExpCharacters = (text: string): string =>
	text.replace(/[.+?^${}()|[\]\\]/g, String.raw`\$&`);

// Each literal part is a capture group.
const patternToRegExp = (pattern: string, flags: "" | "i"): RegExp =>
	new RegExp(
		`^${pattern
			.split("*")
			.map((part) => `(${escapeRegExpCharacters(part)})`)
			.join(".*")}$`,
		flags,
	);

const matchesPattern = (name: string, pattern: string): boolean =>
	patternToRegExp(pattern, pattern.includes("*") ? "" : "i").test(name);

export const projectNameInScope = (name: string, projectScope: string | undefined): boolean =>
	!projectScope || splitPatterns(projectScope).some((pattern) => matchesPattern(name, pattern));

/** Projects jb leaves out although a pattern matches them in another case. */
export const findCaseOnlyMatches = <Project extends NamedProject>(
	projects: Project[],
	projectScope: string | undefined,
): CaseOnlyMatch<Project>[] =>
	projects
		.filter(
			(project) =>
				!projectNameInScope(project.name, projectScope) &&
				!projectNameInScope(project.basename, projectScope),
		)
		.flatMap((project) =>
			splitPatterns(projectScope).flatMap((pattern) => {
				const anyCase = patternToRegExp(pattern, "i");
				const match = anyCase.exec(project.basename) ?? anyCase.exec(project.name);
				return match ? [{ project, pattern, spelling: match.slice(1).join("*") }] : [];
			}),
		);

/** Patterns that match no project even without regard to case. */
export const findUnmatchedPatterns = (
	projects: NamedProject[],
	projectScope: string | undefined,
): string[] =>
	splitPatterns(projectScope).filter((pattern) => {
		const anyCase = patternToRegExp(pattern, "i");
		return !projects.some(({ name, basename }) => anyCase.test(name) || anyCase.test(basename));
	});
