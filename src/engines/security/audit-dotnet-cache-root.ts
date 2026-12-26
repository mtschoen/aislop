import fs from "node:fs";
import path from "node:path";

// Fork-only module: makes the text of project.assets.json independent of where
// the checkout sits, so the .NET audit cache key survives a new workspace folder.

const SCAN_ROOT_MARKER = "<scan-root>";
// A path separator as it appears inside JSON: an escaped backslash or a slash.
const JSON_SEPARATOR = "(?:\\\\\\\\|/)";
const WINDOWS_ROOT = /^(?:[A-Za-z]:|[\\/]{2})/;

const escapeForPattern = (text: string): string => text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

// NuGet records a path in whatever letter case the restore was started with, so
// Windows roots match without regard to case. A filesystem root is left alone.
const rootPattern = (rootDirectory: string): RegExp | null => {
	const segments = rootDirectory.split(/[\\/]/);
	while (segments.at(-1) === "") segments.pop();
	if (segments.length < 2) return null;
	const body = segments
		.map((segment) => escapeForPattern(JSON.stringify(segment).slice(1, -1)))
		.join(JSON_SEPARATOR);
	// The lookahead keeps a sibling such as <root>More from matching.
	return new RegExp(`${body}(?=[\\\\/"])`, WINDOWS_ROOT.test(rootDirectory) ? "gi" : "g");
};

export const replaceScanRoot = (assetsText: string, rootDirectories: string[]): string => {
	const longestFirst = [...new Set(rootDirectories)].sort((a, b) => b.length - a.length);
	return longestFirst.reduce((text, rootDirectory) => {
		const pattern = rootPattern(rootDirectory);
		return pattern ? text.replace(pattern, SCAN_ROOT_MARKER) : text;
	}, assetsText);
};

// NuGet may record the resolved folder when the scan root is reached through a
// link, so both spellings of the root are replaced.
export const scanRootSpellings = (rootDirectory: string): string[] => {
	const resolved = path.resolve(rootDirectory);
	try {
		return [resolved, fs.realpathSync.native(resolved)];
	} catch {
		return [resolved];
	}
};
