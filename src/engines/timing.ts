import type { EngineName } from "./types.js";

interface MsbuildPassTiming {
	label: string;
	elapsed: number;
	lockWait: number;
}

export interface EngineTiming {
	lockWait: number;
	msbuildPasses: MsbuildPassTiming[];
}

type TimingPhase = "started" | "finished";

export interface MsbuildTimingObserver {
	now: () => number;
	observe: (phase: TimingPhase, timing: MsbuildPassTiming) => void;
}

const seconds = (milliseconds: number) => (milliseconds / 1000).toFixed(3);

const writeTiming = (label: string, phase: TimingPhase, elapsed: number, lockWait: number) => {
	const singleLineLabel = label.replace(/[\r\n]/g, " ");
	process.stderr.write(
		`aislop timing: ${singleLineLabel} ${phase} (elapsed ${seconds(elapsed)}s, lock wait ${seconds(lockWait)}s)\n`,
	);
};

export const createEngineTiming = (engine: EngineName, now: () => number, logToStderr: boolean) => {
	const timing: EngineTiming = { lockWait: 0, msbuildPasses: [] };
	const msbuildTiming: MsbuildTimingObserver = {
		now,
		observe: (phase, pass) => {
			if (phase === "finished") {
				timing.msbuildPasses.push(pass);
				timing.lockWait += pass.lockWait;
			}
			if (logToStderr) {
				writeTiming(`MSBuild ${engine}: ${pass.label}`, phase, pass.elapsed, pass.lockWait);
			}
		},
	};
	return {
		timing,
		msbuildTiming,
		log: (phase: TimingPhase, elapsed: number) => {
			if (logToStderr) writeTiming(`engine ${engine}`, phase, elapsed, timing.lockWait);
		},
	};
};
