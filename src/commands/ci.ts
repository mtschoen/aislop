import type { AislopConfig } from "../config/index.js";
import { renderError } from "../ui/error.js";
import { scanCommand } from "./scan.js";
import type { ScanCommandResult } from "./scan-result.js";

interface CiOptions {
	human?: boolean;
	sarif?: boolean;
	changes?: boolean;
	staged?: boolean;
	base?: string;
	skipEngines?: string[];
}

export const ciCommand = async (
	directory: string,
	config: AislopConfig,
	options: CiOptions = {},
): Promise<ScanCommandResult> => {
	try {
		return await scanCommand(directory, config, {
			changes: Boolean(options.changes),
			staged: Boolean(options.staged),
			base: options.base,
			verbose: false,
			json: !options.human && !options.sarif,
			sarif: options.sarif,
			skipEngines: options.skipEngines,
			command: "ci",
		});
	} catch (error) {
		const message = error instanceof Error ? error.message : String(error);
		process.stderr.write(
			renderError({
				message: "ci command failed",
				cause: message,
			}),
		);
		return { exitCode: 1 };
	}
};
