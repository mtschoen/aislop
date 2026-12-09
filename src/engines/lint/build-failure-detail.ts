import { parseMsbuildDiagnosticLine } from "./msbuild-diagnostic-line.js";

// The failure detail for an MSBuild-driven tool (jb inspectcode, Roslynator)
// that ended without a usable report. Such output opens with warnings and ends
// with the failure, so the detail leads with the first distinct lines that
// explain the failure, from either stream, and then keeps each stream's tail.
// Without such a line, keep the first 300 characters of each stream so output
// on one stream cannot shorten the head of the other.
// Every part is bounded, so the whole detail stays within
// MAXIMUM_BUILD_FAILURE_DETAIL_LENGTH. The caller states the exit code.
//
// A line explains the failure when it is either
// - an MSBuild-format diagnostic (msbuild-diagnostic-line.ts) of category error,
//   as MSBuild and Roslynator print them, or
// - a jb build error relay: jb inspectcode (observed with 2026.3) does not echo
//   MSBuild's format but prints each build error from its build pass on one line
//   that starts with this fixed spelling, for example
//   "[MsBuild] <file> (643,5)->(643,5)  MSB4018: The "CL" task failed unexpectedly."
//   jb's own "Warning: ..." lines carry no build error and are not selected.

const JB_BUILD_ERROR_PREFIX = "[MsBuild] ";
const MAXIMUM_ERROR_LINES = 3;
const MAXIMUM_ERROR_LINE_LENGTH = 300;
const HEAD_LENGTH = 300;
const TAIL_LENGTH = 600;

// Three clipped error lines, their separators and labels, plus the tail budget.
export const MAXIMUM_BUILD_FAILURE_DETAIL_LENGTH = 1800;

export interface ToolOutput {
	stdout?: string;
	stderr?: string;
}

const explainsFailure = (line: string): boolean =>
	line.startsWith(JB_BUILD_ERROR_PREFIX) || parseMsbuildDiagnosticLine(line)?.category === "error";

const clip = (line: string): string =>
	line.length <= MAXIMUM_ERROR_LINE_LENGTH
		? line
		: `${line.slice(0, MAXIMUM_ERROR_LINE_LENGTH)}... [truncated ${line.length - MAXIMUM_ERROR_LINE_LENGTH} characters]`;

const distinctErrorLines = (streams: string[]): string[] => {
	const found: string[] = [];
	for (const stream of streams) {
		for (const rawLine of stream.split("\n")) {
			const line = rawLine.trim();
			if (!explainsFailure(line) || found.includes(line)) continue;
			found.push(line);
			if (found.length === MAXIMUM_ERROR_LINES) return found;
		}
	}
	return found;
};

// A stream is named only when both carry output.
const tail = (label: string, output: string, budget: number): string => {
	if (output.length <= budget) return label ? `${label}: ${output}` : output;
	const named = label ? `${label} ` : "";
	return `${named}(last ${budget} of ${output.length} characters): ${output.slice(-budget)}`;
};

const headAndTail = (label: string, output: string, head: number, tail: number): string => {
	if (output.length <= head + tail) return label ? `${label}: ${output}` : output;
	const named = label ? `${label} ` : "";
	return `${named}(first ${head} and last ${tail} of ${output.length} characters): ${output.slice(0, head)}\n...\n${output.slice(-tail)}`;
};

export const describeBuildFailureOutput = ({ stdout, stderr }: ToolOutput): string => {
	const streams = [
		{ label: "stderr", output: stderr?.trim() ?? "" },
		{ label: "stdout", output: stdout?.trim() ?? "" },
	].filter((stream) => stream.output.length > 0);
	if (streams.length === 0) return "no output";
	const parts: string[] = [];
	const errors = distinctErrorLines(streams.map((stream) => stream.output));
	if (errors.length > 0) parts.push(`errors: ${errors.map(clip).join(" | ")}`);
	const tailBudget = Math.floor(TAIL_LENGTH / streams.length);
	const named = streams.length > 1;
	for (const stream of streams) {
		parts.push(
			errors.length > 0
				? tail(named ? stream.label : "", stream.output, tailBudget)
				: headAndTail(named ? stream.label : "", stream.output, HEAD_LENGTH, tailBudget),
		);
	}
	return parts.join("; ");
};
