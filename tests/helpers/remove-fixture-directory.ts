import fs from "node:fs";
import { killActiveChildren } from "../../src/utils/subprocess.js";

/**
 * Teardown for a fixture directory that scanners ran in. A test that timed out still
 * has its scanner running there, and Windows refuses to remove a running process's
 * working directory, so kill what is left first. A terminated process can also hold the
 * directory for a few seconds after taskkill has reported success, hence the retries. They
 * need the promise API: Node 22.19 fs.rmSync gives up on EBUSY without retrying.
 */
export const removeFixtureDirectory = async (directory: string): Promise<void> => {
	killActiveChildren();
	await fs.promises.rm(directory, {
		recursive: true,
		force: true,
		maxRetries: 10,
		retryDelay: 200,
	});
};
