import fs from "node:fs";
import os from "node:os";
import path from "node:path";

// aislop finds a project (a ".git" entry or an ".aislop/config.yml"), its config and its
// Git state by walking up from the working directory. A fixture that stands for a standalone project (or for no project at all)
// therefore must not live below a checkout, which happens when a launcher points the
// temp directory under one.
const marksProject = (directory: string): boolean =>
	fs.existsSync(path.join(directory, ".git")) ||
	fs.existsSync(path.join(directory, ".aislop", "config.yml"));

const topmostProjectAncestor = (start: string): string | null => {
	let topmost: string | null = null;
	let current = path.resolve(start);
	while (true) {
		if (marksProject(current)) topmost = current;
		const parent = path.dirname(current);
		if (parent === current) return topmost;
		current = parent;
	}
};

const isWritableDirectory = (directory: string): boolean => {
	try {
		fs.rmdirSync(fs.mkdtempSync(path.join(directory, "aislop-writable-")));
		return true;
	} catch {
		return false;
	}
};

// The directory under which standalone fixtures are made: the temp directory when no
// project encloses it, otherwise the nearest writable directory above the outermost
// enclosing project, which no project encloses.
export const standaloneTempRoot = (tempDirectory: string = os.tmpdir()): string => {
	const canonicalTempDirectory = fs.realpathSync(path.resolve(tempDirectory));
	const outermost = topmostProjectAncestor(canonicalTempDirectory);
	if (outermost === null) return canonicalTempDirectory;
	for (
		let candidate = path.dirname(outermost);
		candidate !== path.dirname(candidate);
		candidate = path.dirname(candidate)
	) {
		if (isWritableDirectory(candidate)) return candidate;
	}
	throw new Error(`no writable directory outside the project enclosing ${tempDirectory}`);
};

export const makeStandaloneTempDir = (prefix: string): string =>
	fs.mkdtempSync(path.join(standaloneTempRoot(), prefix));
