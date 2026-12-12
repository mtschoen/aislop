import path from "node:path";
import { projectRelativePosix } from "../utils/paths.js";
import {
	SUBPROCESS_SHUTDOWN_GRACE_MS,
	SubprocessTimeoutError,
	trackSubprocessTimeouts,
} from "../utils/subprocess.js";
import type { MsbuildTimingObserver } from "./timing.js";
import type { EngineContext } from "./types.js";

// Fork-only module. Every C# pass that loads MSBuild (jb inspectcode with its
// build, roslynator analyze, dotnet format) runs a design-time build that writes
// shared files under each project's obj/<tfm>/ (XamlCompiler input and output
// json, *.AssemblyReference.cache). Two such passes on the same projects race on
// those files and one loses with "Msbuild failed when processing the file", which
// the coverage gate correctly reports as a project that was not analyzed. The
// engines run concurrently, so each pass takes this lock around its tool process.
//
// The per-project NuGet audit (`dotnet list <project.csproj> package`) queues
// here too, but for contention rather than a shared output file: it evaluates
// each project through MSBuild without necessarily writing the files above, and
// four of those evaluations running while jb inspectcode compiles the solution
// across every core starved the audits past their timeout, reporting projects as
// unaudited. Waiting in the queue does not consume a subprocess's own timeout -
// each project audit gets its full budget once it starts - and a pass that times
// out still holds the lock only until its killed tree confirms termination, or
// the shutdown grace expires. Serialization bounds the contention; it does not
// make an unreachable package index or a genuinely slow evaluation succeed.
//
// Granularity is the resolved scan root: projects can be shared between several
// solutions under one root, so a per-solution key would still let two passes
// touch the same obj directory. Different roots never block each other, and
// passes that do not load MSBuild never take the lock. The audit takes the lock
// once around its whole group of up to four concurrent project audits, not once
// per project: this lock is not reentrant, and a per-project turn would let an
// unrelated pass interleave between two audits of one solution.

const tails = new Map<string, Promise<void>>();

const waitForBoundedTerminations = async (
	terminations: ReadonlySet<Promise<void>>,
): Promise<void> => {
	if (terminations.size === 0) return;
	let graceTimer: NodeJS.Timeout | undefined;
	try {
		await Promise.race([
			Promise.allSettled(terminations),
			new Promise<void>((resolve) => {
				graceTimer = setTimeout(resolve, SUBPROCESS_SHUTDOWN_GRACE_MS);
			}),
		]);
	} finally {
		if (graceTimer) clearTimeout(graceTimer);
	}
};

/** Run `task` once every earlier pass for the same scan root has settled and any
 *  timed-out subprocess tree it started has terminated (bounded by the shutdown
 *  grace period). A rejected or thrown task releases the lock for the next one
 *  after termination completes. */
export const runSerializedMsbuildPass = async <T>(
	rootDirectory: string,
	task: () => Promise<T>,
	timing?: MsbuildTimingObserver & { label: string },
): Promise<T> => {
	const key = path.resolve(rootDirectory);
	const queued = tails.get(key);
	const previous = queued ?? Promise.resolve();
	const queuedAt = timing?.now() ?? 0;
	let release!: () => void;
	const released = new Promise<void>((resolve) => {
		release = resolve;
	});
	const tail = previous.then(() => released);
	tails.set(key, tail);
	await previous;
	const terminations = new Set<Promise<void>>();
	let startedAt = 0;
	let lockWait = 0;
	try {
		if (timing) {
			startedAt = timing.now();
			lockWait = queued ? startedAt - queuedAt : 0;
			timing.observe("started", { label: timing.label, elapsed: 0, lockWait });
		}
		return await trackSubprocessTimeouts(terminations, task);
	} catch (error) {
		if (error instanceof SubprocessTimeoutError) {
			terminations.add(error.terminated);
		}
		throw error;
	} finally {
		try {
			await waitForBoundedTerminations(terminations);
		} finally {
			release();
			if (tails.get(key) === tail) tails.delete(key);
			timing?.observe("finished", {
				label: timing.label,
				elapsed: timing.now() - startedAt,
				lockWait,
			});
		}
	}
};

export const runEngineMsbuildPass = <Result>(
	context: Pick<EngineContext, "rootDirectory" | "msbuildTiming">,
	tool: string,
	target: string | undefined,
	task: () => Promise<Result>,
): Promise<Result> => {
	const { rootDirectory, msbuildTiming } = context;
	if (!msbuildTiming) return runSerializedMsbuildPass(rootDirectory, task);
	const label = target ? `${tool} (${projectRelativePosix(rootDirectory, target)})` : tool;
	return runSerializedMsbuildPass(rootDirectory, task, { ...msbuildTiming, label });
};
