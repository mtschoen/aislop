// jb's --project is a ';'-separated list of wildcard patterns over project names.
const escapeRegExpCharacters = (text: string): string =>
	text.replace(/[.+^${}()|[\]\\]/g, String.raw`\$&`);

// A jb wildcard: '*' matches any run, '?' any single character.
const wildcardToRegExp = (pattern: string): RegExp =>
	new RegExp(
		`^${pattern
			.split("*")
			.map((part) => part.split("?").map(escapeRegExpCharacters).join("."))
			.join(".*")}$`,
		"i",
	);

// jb's --project is a ';'-separated list of project-name wildcards.
export const projectNameInScope = (name: string, projectScope: string | undefined): boolean => {
	if (!projectScope) return true;
	return projectScope
		.split(";")
		.filter((pattern) => pattern.length > 0)
		.some((pattern) => wildcardToRegExp(pattern).test(name));
};
