// One line of MSBuild and Visual Studio diagnostic output, read by the fixed
// grammar Microsoft documents for tools that MSBuild runs
// (https://learn.microsoft.com/visualstudio/msbuild/msbuild-diagnostic-format-for-tasks):
//
//   Origin : [Subcategory ]Category[ Code] : Text
//
// - Origin may be blank. When present it is a tool name or a file name with an
//   optional parenthesized location; only a leading drive letter ("C:") may
//   hold a colon, so the origin ends at the first colon after it.
// - Category is "error" or "warning" in any case; Subcategory is any words
//   before it; Code is one token without spaces and may be absent.
// - Text is everything after the colon that closes the category clause.
//
// MSBuild reads tool output one line at a time and so does this recognizer.
// The console logger indents lines and, in a multi-processor build, prefixes
// them with a node number ("12>"); both are accepted before the origin.

export interface MsbuildDiagnosticLine {
	origin: string;
	subcategory: string;
	category: "error" | "warning";
	code: string;
	text: string;
}

type CategoryClause = Omit<MsbuildDiagnosticLine, "origin">;

const asCategory = (word: string | undefined): "error" | "warning" | null => {
	const lowered = word?.toLowerCase();
	return lowered === "error" || lowered === "warning" ? lowered : null;
};

// "[Subcategory ]Category[ Code] : Text", the part after the origin's colon.
const parseCategoryClause = (rest: string): CategoryClause | null => {
	const colon = rest.indexOf(":");
	if (colon < 0) return null;
	const words = rest
		.slice(0, colon)
		.split(" ")
		.filter((word) => word.length > 0);
	const text = rest.slice(colon + 1).trim();
	const last = words.length - 1;
	const categoryBeforeCode = asCategory(words[last - 1]);
	if (words.length >= 2 && categoryBeforeCode) {
		return {
			subcategory: words.slice(0, last - 1).join(" "),
			category: categoryBeforeCode,
			code: words[last] ?? "",
			text,
		};
	}
	const categoryAlone = asCategory(words[last]);
	if (!categoryAlone) return null;
	return { subcategory: words.slice(0, last).join(" "), category: categoryAlone, code: "", text };
};

const isAsciiLetter = (character: string | undefined): boolean =>
	character !== undefined &&
	((character >= "a" && character <= "z") || (character >= "A" && character <= "Z"));

const isAsciiDigit = (character: string | undefined): boolean =>
	character !== undefined && character >= "0" && character <= "9";

const withoutNodePrefix = (line: string): string => {
	let index = 0;
	while (isAsciiDigit(line[index])) index += 1;
	return index > 0 && line[index] === ">" ? line.slice(index + 1) : line;
};

export const parseMsbuildDiagnosticLine = (rawLine: string): MsbuildDiagnosticLine | null => {
	const line = withoutNodePrefix(rawLine.trim()).trimStart();
	const originSearchStart = isAsciiLetter(line[0]) && line[1] === ":" ? 2 : 0;
	const originEnd = line.indexOf(":", originSearchStart);
	if (originEnd >= 0) {
		const clause = parseCategoryClause(line.slice(originEnd + 1));
		if (clause) return { origin: line.slice(0, originEnd).trim(), ...clause };
	}
	const blankOrigin = parseCategoryClause(line);
	return blankOrigin ? { origin: "", ...blankOrigin } : null;
};
