import fs from "node:fs";
import os from "node:os";
import path from "node:path";

// aislop finds a project (a ".git" entry or an ".aislop/config.yml"), its config and its
// Git state by walking up from the working directory. A fixture that stands for a standalone
// project (or for no project at all) therefore must not live below a checkout. A launcher can
// point the temp directory under one; writing above the configured temp directory (a parent
// project, the account home) is not allowed, so such a launcher names a second directory,
// outside every checkout, in this test-only variable.
const STANDALONE_ROOT_VARIABLE = "AISLOP_TEST_STANDALONE_ROOT";
const OUTSIDE_EVERY_PROJECT = "a directory outside every Git checkout and aislop project";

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

// The configured temp directory, or an error when a project encloses it.
export const standaloneTempRoot = (tempDirectory: string = os.tmpdir()): string => {
	const directory = realTempDirectory(tempDirectory);
	const project = enclosingProject(directory);
	if (project === null) return directory;
	throw new Error(
		`temp directory ${directory} is inside the project at ${project}; ` +
			`set ${STANDALONE_ROOT_VARIABLE} to ${OUTSIDE_EVERY_PROJECT}, ` +
			"or point TMPDIR (TEMP on Windows) at one",
	);
};

// The deepest part of a path that exists, with links resolved. Nothing below it can hold a
// project marker yet, so it is enough to check before creating the rest.
const realExistingAncestor = (directory: string): string => {
	let current = directory;
	while (!fs.existsSync(current) && path.dirname(current) !== current) {
		current = path.dirname(current);
	}
	return fs.realpathSync(current);
};

const explicitStandaloneRoot = (configured: string): string => {
	const directory = path.resolve(configured);
	const described = `${STANDALONE_ROOT_VARIABLE} directory ${directory}`;
	const unusable = (error: unknown) => new Error(`${described} is not usable`, { cause: error });
	let project: string | null;
	try {
		project = enclosingProject(realExistingAncestor(directory));
	} catch (error) {
		throw unusable(error);
	}
	if (project !== null) {
		throw new Error(
			`${described} is inside the project at ${project}; set it to ${OUTSIDE_EVERY_PROJECT}`,
		);
	}
	try {
		fs.mkdirSync(directory, { recursive: true });
		return fs.realpathSync(directory);
	} catch (error) {
		throw unusable(error);
	}
};

// The directory under which standalone fixtures are made: the explicit root when one is
// named, otherwise the temp directory. Never a directory found by climbing.
const standaloneFixtureRoot = (): string => {
	const configured = process.env[STANDALONE_ROOT_VARIABLE];
	return configured ? explicitStandaloneRoot(configured) : standaloneTempRoot();
};

export const makeStandaloneTempDir = (prefix: string): string =>
	fs.mkdtempSync(path.join(standaloneFixtureRoot(), prefix));
