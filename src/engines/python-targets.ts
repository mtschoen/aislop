import path from "node:path";
import { getSourceFiles, getTestFiles } from "../utils/source-files.js";
import { resolveToolBinary } from "../utils/tooling.js";
import type { EngineContext } from "./types.js";

const PYTHON_EXTENSIONS = new Set([".py", ".pyi"]);

const normalizeProjectPath = (filePath: string): string => filePath.split(path.sep).join("/");

export const getPythonTargets = (context: EngineContext): string[] => {
	const files = context.files ?? getSourceFiles(context);
	const targets = files
		.filter((filePath) => PYTHON_EXTENSIONS.has(path.extname(filePath).toLowerCase()))
		.map((filePath) => {
			const absolutePath = path.isAbsolute(filePath)
				? filePath
				: path.resolve(context.rootDirectory, filePath);
			return normalizeProjectPath(path.relative(context.rootDirectory, absolutePath));
		})
		.filter((filePath) => filePath.length > 0 && !filePath.startsWith(".."));

	return [...new Set(targets)];
};

export const getPythonLintTargets = (context: EngineContext): string[] =>
	getPythonTargets({
		...context,
		files: [...getSourceFiles(context), ...getTestFiles(context)],
	});

export const getRuffDiagnosticPath = (rootDirectory: string, filePath: string): string => {
	const relativePath = path.isAbsolute(filePath)
		? path.relative(rootDirectory, filePath)
		: filePath;

	return normalizeProjectPath(relativePath);
};

export const resolveRuffBinary = (context: EngineContext): string =>
	resolveToolBinary("ruff", {
		projectRoot:
			context.config.allowProjectLocalTools === false ? undefined : context.rootDirectory,
	});
