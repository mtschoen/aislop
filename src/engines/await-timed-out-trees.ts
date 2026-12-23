import { trackSubprocessTimeouts } from "../utils/subprocess.js";

/**
 * Settle only after the process tree of every tool that timed out inside `task` has
 * exited (each wait is bounded by the shutdown grace). A tree that is still exiting
 * holds its working directory in the scanned project, so a scan that returns first
 * leaves its caller unable to remove that directory on Windows.
 */
export const runUntilTimedOutTreesExit = async <T>(task: () => Promise<T>): Promise<T> => {
	const terminations = new Set<Promise<void>>();
	try {
		return await trackSubprocessTimeouts(terminations, task);
	} finally {
		await Promise.allSettled(terminations);
	}
};
