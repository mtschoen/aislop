import {
	DEFAULT_DOTNET_FORMAT_SUBCOMMANDS,
	DOTNET_FORMAT_SUBCOMMANDS,
	type DotnetFormatSubcommand,
} from "../../config/schema.js";

// One `dotnet format` invocation: a single subcommand, or `all` for the plain
// command, which runs every subcommand against one workspace load.
export type DotnetFormatPass = DotnetFormatSubcommand | "all";

// Configured subcommands in canonical order with duplicates removed, so a
// config listing `[style, whitespace]` runs the same passes as `[whitespace, style]`.
export const orderedDotnetFormatSubcommands = (
	configured: readonly DotnetFormatSubcommand[] | undefined,
): DotnetFormatSubcommand[] => {
	const requested = new Set(configured ?? DEFAULT_DOTNET_FORMAT_SUBCOMMANDS);
	return DOTNET_FORMAT_SUBCOMMANDS.filter((subcommand) => requested.has(subcommand));
};

// Selecting every subcommand is exactly the plain `dotnet format` command that a
// CI format gate runs, so it is one invocation instead of three loads of the solution.
export const dotnetFormatPassesFor = (
	configured: readonly DotnetFormatSubcommand[] | undefined,
): DotnetFormatPass[] => {
	const ordered = orderedDotnetFormatSubcommands(configured);
	return ordered.length === DOTNET_FORMAT_SUBCOMMANDS.length ? ["all"] : ordered;
};

// Opting in to `style` or `analyzers` means the repository treats `dotnet format`
// as a gate, so its findings must fail `aislop ci`: warnings barely move a score.
export const isGateSelection = (
	configured: readonly DotnetFormatSubcommand[] | undefined,
): boolean => orderedDotnetFormatSubcommands(configured).some((name) => name !== "whitespace");
