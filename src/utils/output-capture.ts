import { closeSync, mkdtempSync, openSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";

export interface OutputCapture {
	tempDir: string;
	stdoutPath: string;
	stderrPath: string;
	outFd: number;
	errFd: number;
}

// Output goes through temp files instead of pipes: the OS pipe buffer is
// 64KB, and on Windows a child-side pipe write() is synchronous, blocking
// once that buffer fills until the parent drains it. A parent stuck in a
// long synchronous pass (e.g. aislop's per-file engine work) never drains,
// so the child would stall at zero CPU; a file write needs no parent at all.
export const createOutputCapture = (): OutputCapture => {
	const tempDir = mkdtempSync(path.join(tmpdir(), "aislop-"));
	const stdoutPath = path.join(tempDir, "stdout.log");
	const stderrPath = path.join(tempDir, "stderr.log");
	let outFd: number | undefined;
	try {
		outFd = openSync(stdoutPath, "w");
		const errFd = openSync(stderrPath, "w");
		return { tempDir, stdoutPath, stderrPath, outFd, errFd };
	} catch (error) {
		if (outFd !== undefined) {
			try {
				closeSync(outFd);
			} catch {
				// stdout fd may already be unusable if the failure came from
				// opening stderr; nothing more to release for it either way.
			}
		}
		try {
			rmSync(tempDir, { recursive: true, force: true });
		} catch {
			// Best-effort: leaking an occasional temp dir is acceptable.
		}
		throw error;
	}
};
