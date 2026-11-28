import { mkdirSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";

import type { DaemonPaths } from "./paths.js";
import { OMO_LSP_DAEMON_CALLER_SCOPED } from "./runtime-contract.js";

// #15470: an engine started for a separate agent directory gets a daemon of its own. Each process that uses it
// records its pid under the daemon directory before the daemon is ensured; the daemon ends once none of them is
// alive and nothing is connected, so nothing of that engine outlives it.

export function isCallerScoped(env: NodeJS.ProcessEnv = process.env): boolean {
	return env[OMO_LSP_DAEMON_CALLER_SCOPED] === "1";
}

function callersDirectory(paths: DaemonPaths): string {
	return join(paths.dir, "callers");
}

const registered = new Set<string>();

export function registerDaemonCaller(paths: DaemonPaths, pid: number = process.pid): void {
	const key = `${paths.dir}\0${pid}`;
	if (registered.has(key)) return;
	mkdirSync(callersDirectory(paths), { recursive: true, mode: 0o700 });
	writeFileSync(join(callersDirectory(paths), String(pid)), "", { mode: 0o600 });
	registered.add(key);
}

export function processIsAlive(pid: number): boolean {
	try {
		process.kill(pid, 0);
		return true;
	} catch (error) {
		return (error as NodeJS.ErrnoException).code === "EPERM";
	}
}

/** Live registered callers; the records of callers that are gone are removed. */
export function countLiveCallers(paths: DaemonPaths, isAlive: (pid: number) => boolean = processIsAlive): number {
	let names: string[];
	try {
		names = readdirSync(callersDirectory(paths));
	} catch {
		return 0;
	}
	let live = 0;
	for (const name of names) {
		const pid = Number(name);
		if (Number.isSafeInteger(pid) && pid > 0 && isAlive(pid)) live += 1;
		else rmSync(join(callersDirectory(paths), name), { force: true });
	}
	return live;
}
