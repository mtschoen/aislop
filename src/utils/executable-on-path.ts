import fs from "node:fs";
import path from "node:path";

const WINDOWS_DEFAULT_EXECUTABLE_EXTENSIONS = ".COM;.EXE;.BAT;.CMD";

// A real executable, not just any entry that exists: a directory or a stale
// non-executable file named like the tool would pass existsSync but fail at spawn.
// On Windows ACL checks are not reliably observable via fs.
export const isExecutableFile = (candidate: string): boolean => {
	try {
		if (!fs.statSync(candidate).isFile()) return false;
		if (process.platform !== "win32") fs.accessSync(candidate, fs.constants.X_OK);
		return true;
	} catch {
		return false;
	}
};

// The names `where.exe` accepts for a bare command on Windows: the name itself, then the
// name with each PATHEXT extension. Elsewhere `which` accepts only the name itself.
const candidateNames = (command: string): string[] => {
	if (process.platform !== "win32") return [command];
	const extensions = (process.env.PATHEXT || WINDOWS_DEFAULT_EXECUTABLE_EXTENSIONS)
		.split(";")
		.filter((extension) => extension.length > 0);
	return [command, ...extensions.map((extension) => `${command}${extension.toLowerCase()}`)];
};

// The first executable file named `command` in a PATH directory, or null. Answers the
// question `which` and `where.exe` answer without creating a process: discovery asks it
// for twenty-two tools per scan, and on Windows each process creation costs hundreds of
// milliseconds, and seconds on a loaded machine.
export const findExecutableOnPath = (command: string): string | null => {
	const searchPath = process.env.PATH;
	if (searchPath === undefined) return null;
	const names = candidateNames(command);
	for (const directory of searchPath.split(path.delimiter)) {
		// An empty POSIX PATH entry means the current directory.
		if (!directory && process.platform === "win32") continue;
		// On POSIX, let the filesystem resolve symlinks before interpreting `..`.
		const prefix = directory.endsWith("/") ? directory : `${directory || "."}/`;
		for (const name of names) {
			const candidate = process.platform === "win32" ? path.join(directory, name) : prefix + name;
			if (isExecutableFile(candidate)) return candidate;
		}
	}
	return null;
};
