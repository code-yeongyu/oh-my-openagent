import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";

import { countLiveCallers, registerDaemonCaller } from "../src/caller-scope.js";
import { type DaemonServerHandle, startDaemonServer } from "../src/daemon-server.js";
import { daemonTestPaths } from "./daemon-path-fixture.js";

// #15470: a daemon started for one agent directory (OMO_LSP_DAEMON_CALLER_SCOPED=1) belongs to the engine processes
// that use it and ends once none of them is alive, so nothing of that engine outlives its last process.
const directories: string[] = [];
const servers: DaemonServerHandle[] = [];

afterEach(async () => {
	for (const server of servers.splice(0)) await server.close();
	for (const directory of directories.splice(0)) rmSync(directory, { recursive: true, force: true });
});

function withTimeout<T>(promise: Promise<T>, what: string): Promise<T> {
	return Promise.race([
		promise,
		new Promise<T>((_, reject) => setTimeout(() => reject(new Error(`waited 5s for ${what}`)), 5_000)),
	]);
}

describe("caller-scoped daemon lifetime", () => {
	it("#given a scoped daemon with a live caller #when the caller dies #then the daemon shuts down and drops the record", async () => {
		const base = mkdtempSync(join(tmpdir(), "lsp-caller-scope-"));
		directories.push(base);
		const paths = daemonTestPaths(base);
		const callerPid = 424242;
		registerDaemonCaller(paths, callerPid);
		let alive = true;
		let checkedWhileAlive!: () => void;
		const firstCheck = new Promise<void>((resolve) => (checkedWhileAlive = resolve));
		let shutDown!: () => void;
		let aliveAtShutdown: boolean | undefined;
		const shutdown = new Promise<void>((resolve) => (shutDown = resolve));
		const server = await startDaemonServer(paths, {
			callerScoped: true,
			idleCheckIntervalMs: 10,
			isCallerAlive: (pid) => {
				if (pid === callerPid && alive) checkedWhileAlive();
				return pid === callerPid && alive;
			},
			onIdleShutdown: () => {
				aliveAtShutdown ??= alive;
				shutDown();
			},
		});
		servers.push(server);

		await withTimeout(firstCheck, "a liveness check while the caller lives");
		alive = false;
		await withTimeout(shutdown, "the scoped daemon to shut down");

		expect(aliveAtShutdown).toBe(false);
		expect(countLiveCallers(paths, () => true)).toBe(0);
	});
});
