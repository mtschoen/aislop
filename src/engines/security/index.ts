import type {
	Diagnostic,
	DotnetAuditRecord,
	Engine,
	EngineContext,
	EngineResult,
} from "../types.js";
import { inspectDependencyAudit } from "./audit.js";
import { detectRiskyConstructs } from "./risky.js";
import { scanSecrets } from "./secrets.js";

export const securityEngine: Engine = {
	name: "security",

	async run(context: EngineContext): Promise<EngineResult> {
		const diagnostics: Diagnostic[] = [];
		let dotnetAudit: DotnetAuditRecord[] | undefined;

		const auditPromise: Promise<{
			diagnostics: Diagnostic[];
			dotnetAudit?: DotnetAuditRecord[];
		}> = context.config.security.audit
			? inspectDependencyAudit(context)
			: Promise.resolve({ diagnostics: [] });

		const [secretsResult, riskyResult, auditResult] = await Promise.allSettled([
			scanSecrets(context),
			detectRiskyConstructs(context),
			auditPromise,
		]);
		if (secretsResult.status === "fulfilled") diagnostics.push(...secretsResult.value);
		if (riskyResult.status === "fulfilled") diagnostics.push(...riskyResult.value);
		if (auditResult.status === "fulfilled") {
			diagnostics.push(...auditResult.value.diagnostics);
			dotnetAudit = auditResult.value.dotnetAudit;
		}

		return {
			engine: "security",
			diagnostics,
			elapsed: 0,
			skipped: false,
			...(dotnetAudit?.length ? { dotnetAudit } : {}),
		};
	},
};
