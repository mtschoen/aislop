import fs from "node:fs";
import path from "node:path";

// A bare `bash` on Windows can be the WSL launcher (System32 or WindowsApps), which
// does not honor the Windows PATH or POSIX tool lookups. Use the bash that ships
// beside git (Git\cmd\git.exe -> Git\bin\bash.exe) when it exists.
export const resolveBash = (): string => {
	if (process.platform !== "win32") return "bash";
	for (const directory of (process.env.PATH ?? "").split(path.delimiter)) {
		if (!fs.existsSync(path.join(directory, "git.exe"))) continue;
		const candidate = path.resolve(directory, "..", "bin", "bash.exe");
		if (fs.existsSync(candidate)) return candidate;
	}
	return "bash";
};
