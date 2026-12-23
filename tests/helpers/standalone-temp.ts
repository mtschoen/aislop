import fs from "node:fs";
import os from "node:os";
import path from "node:path";

// aislop finds a project (a ".git" entry or an ".aislop/config.yml"), its config and its
// Git state by walking up from the working directory. A fixture that stands for a standalone
// project (or for no project at all) therefore must not live below a checkout. A launcher can
// point the temp directory under one; the fixtures then have nowhere to go, because writing
// above the configured temp directory (a parent project, the account home) is not allowed.
const marksProject = (directory: string): boolean =>
	fs.existsSync(path.join(directory, ".git")) ||
	fs.existsSync(path.join(directory, ".aislop", "config.yml"));

const enclosingProject = (start: string): string | null => {
	let current = start;
	while (true) {
		if (marksProject(current)) return current;
		const parent = path.dirname(current);
		if (parent === current) return null;
		current = parent;
	}
};

// Links and junctions are resolved, so that the ancestors checked are the real ones.
const realTempDirectory = (tempDirectory: string): string => {
	try {
		return fs.realpathSync(path.resolve(tempDirectory));
	} catch (error) {
		throw new Error(`temp directory ${tempDirectory} is not usable`, { cause: error });
	}
};

// The directory under which standalone fixtures are made: the configured temp directory,
// or an error when a project encloses it.
export const standaloneTempRoot = (tempDirectory: string = os.tmpdir()): string => {
	const directory = realTempDirectory(tempDirectory);
	const project = enclosingProject(directory);
	if (project === null) return directory;
	throw new Error(
		`temp directory ${directory} is inside the project at ${project}; ` +
			"set TMPDIR (TEMP on Windows) to a directory outside every Git checkout and aislop project",
	);
};

export const makeStandaloneTempDir = (prefix: string): string =>
	fs.mkdtempSync(path.join(standaloneTempRoot(), prefix));
