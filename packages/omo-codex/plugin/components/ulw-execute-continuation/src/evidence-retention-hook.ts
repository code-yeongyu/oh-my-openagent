import { sweepExpiredEvidence } from "../../ulw-loop/src/evidence-retention.js";

export interface EvidenceRetentionHookDeps {
	readonly loadRetentionDays: (cwd: string) => number;
	readonly now: () => number;
	readonly log: (line: string) => void;
}

export function runEvidenceRetentionHook(input: unknown, deps: EvidenceRetentionHookDeps): void {
	const cwd = sessionCwd(input);
	if (cwd === undefined) return;
	let retentionDays: number;
	try {
		retentionDays = deps.loadRetentionDays(cwd);
	} catch (error) {
		deps.log(`[omo] evidence retention skipped: configuration unreadable (${errorMessage(error)})`);
		return;
	}
	const { removed, failed } = sweepExpiredEvidence(cwd, { retentionDays, now: deps.now() });
	for (const path of removed) deps.log(`[omo] evidence retention removed ${path} (older than ${retentionDays} days)`);
	for (const failure of failed)
		deps.log(`[omo] evidence retention could not remove ${failure.path}: ${failure.message}`);
}

function sessionCwd(input: unknown): string | undefined {
	if (typeof input !== "object" || input === null || !("cwd" in input)) return undefined;
	return typeof input.cwd === "string" && input.cwd.length > 0 ? input.cwd : undefined;
}

function errorMessage(error: unknown): string {
	return error instanceof Error ? error.message : String(error);
}
