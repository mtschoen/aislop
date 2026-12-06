import type { AislopConfig } from "../config/index.js";
import type { EngineContext } from "../engines/types.js";
import type { Language } from "../utils/discover.js";
import { readAislopIgnorePatterns } from "../utils/source-files.js";
import type { ProjectInfo } from "./fix-pipeline.js";
import type { ScanFileScope } from "./scan-file-scope.js";

export const createEngineContext = (
	rootDirectory: string,
	projectInfo: ProjectInfo,
	config: AislopConfig,
	options: {
		safe?: boolean;
		scope?: ScanFileScope;
		dependencyAuditLanguages?: Language[];
	} = {},
): EngineContext => ({
	rootDirectory,
	languages: projectInfo.languages,
	dependencyAuditLanguages: options.dependencyAuditLanguages,
	frameworks: projectInfo.frameworks,
	// Fixers rewrite files, so the exclude list has to reach them: without it a
	// whole-project tool such as dotnet format would reformat excluded code.
	excludePatterns: [...config.exclude, ...readAislopIgnorePatterns(rootDirectory)],
	includePatterns: config.include,
	installedTools: options.safe
		? { ...projectInfo.installedTools, rubocop: false, "php-cs-fixer": false }
		: projectInfo.installedTools,
	config: {
		quality: config.quality,
		security: config.security,
		lint: config.lint,
		format: config.format,
		aiSlop: config.aiSlop,
		overrides: config.overrides,
		rules: config.rules,
		imports: config.imports,
	},
	...(options.scope
		? {
				// Kept apart the way scan does it: merging them made scoped fixers rewrite test
				// files that an unscoped fix never touches.
				files: options.scope.files,
				testFiles: options.scope.testFiles,
				projectFiles: options.scope.projectFiles,
				trackedArtifactFiles: options.scope.trackedArtifactFiles,
				dependencyAuditFiles: options.scope.dependencyAuditFiles,
				dependencyAuditScope: options.scope.dependencyAuditScope,
			}
		: {}),
});
