import { type Dirent, lstatSync, readdirSync, rmSync } from "node:fs";
import { join } from "node:path";
import { hasCode } from "./plan-log.js";

const DAY_MS = 86_400_000;
const EVIDENCE_PATH = [".omo", "evidence"] as const;
// ulw-loop writes every session under one shared folder, so each session folder ages on its own.
const SESSION_GROUPS: ReadonlySet<string> = new Set(["ulw"]);

export interface EvidenceRetentionOptions {
	readonly retentionDays: number;
	readonly now: number;
}

export interface EvidenceRetentionResult {
	readonly removed: string[];
	readonly failed: { readonly path: string; readonly message: string }[];
}

// Symlinks are never followed: a linked `.omo` or `.omo/evidence` stops the sweep, and a link inside the tree counts
// only by its own timestamp and is removed as a link, never through it.
export function sweepExpiredEvidence(repoRoot: string, options: EvidenceRetentionOptions): EvidenceRetentionResult {
	const result: EvidenceRetentionResult = { removed: [], failed: [] };
	if (options.retentionDays <= 0) return result;
	const root = join(repoRoot, ...EVIDENCE_PATH);
	if (!isRealDirectory(join(repoRoot, EVIDENCE_PATH[0])) || !isRealDirectory(root)) return result;
	const cutoff = options.now - options.retentionDays * DAY_MS;
	let folders: string[][];
	try {
		folders = retentionUnits(root);
	} catch (error) {
		result.failed.push({ path: EVIDENCE_PATH.join("/"), message: errorMessage(error) });
		return result;
	}
	for (const folder of folders) {
		const display = [...EVIDENCE_PATH, ...folder].join("/");
		const path = join(root, ...folder);
		try {
			if (newestTimestamp(path) >= cutoff) continue;
			rmSync(path, { recursive: true, force: true });
			result.removed.push(display);
		} catch (error) {
			result.failed.push({ path: display, message: errorMessage(error) });
		}
	}
	return result;
}

function retentionUnits(root: string): string[][] {
	const units: string[][] = [];
	for (const entry of directoryEntries(root)) {
		if (!entry.isDirectory()) continue;
		if (!SESSION_GROUPS.has(entry.name)) {
			units.push([entry.name]);
			continue;
		}
		for (const session of directoryEntries(join(root, entry.name))) {
			if (session.isDirectory()) units.push([entry.name, session.name]);
		}
	}
	return units;
}

function newestTimestamp(path: string): number {
	let newest = lstatSync(path).mtimeMs;
	for (const entry of directoryEntries(path)) {
		const child = join(path, entry.name);
		const stamp = entry.isDirectory() ? newestTimestamp(child) : lstatSync(child).mtimeMs;
		if (stamp > newest) newest = stamp;
	}
	return newest;
}

function directoryEntries(path: string): Dirent[] {
	return readdirSync(path, { withFileTypes: true });
}

function isRealDirectory(path: string): boolean {
	try {
		return lstatSync(path).isDirectory();
	} catch (error) {
		if (hasCode(error, "ENOENT") || hasCode(error, "ENOTDIR")) return false;
		throw error;
	}
}

function errorMessage(error: unknown): string {
	return error instanceof Error ? error.message : String(error);
}
