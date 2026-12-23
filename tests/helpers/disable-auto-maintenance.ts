import fs from "node:fs";
import path from "node:path";

// `git commit` and `git push` start `git maintenance run --auto`, which holds
// `objects/maintenance.lock`. Where git detaches it, the command returns while
// the child still has to remove the lock, so a recursive copy of the repository
// can list the file and then fail with ENOENT. A config append costs no spawn.
export const disableAutoMaintenance = (gitDirectory: string): void => {
	fs.appendFileSync(path.join(gitDirectory, "config"), "[maintenance]\n\tauto = false\n");
};
