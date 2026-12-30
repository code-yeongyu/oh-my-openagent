import type { ChildProcess, SpawnOptions } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";

import {
	DaemonUnreachableError,
	type EnsureDaemonDeps,
	ensureDaemonRunning,
	resolveDaemonNodeExecutable,
	spawnDaemonProcess,
} from "../src/ensure-daemon.js";
import { runBunChild } from "./bun-child.js";
import { daemonTestPaths } from "./daemon-path-fixture.js";

const PATHS = daemonTestPaths("/tmp/ensure-test", "9.9.9");
const tempDirectories: string[] = [];

afterEach(() => {
	for (const dir of tempDirectories.splice(0)) rmSync(dir, { recursive: true, force: true });
});

interface Harness {
	deps: EnsureDaemonDeps;
	counts: { spawn: number };
}

function makeHarness(config: { probeQueue: boolean[]; onSpawnPush?: boolean[] }): Harness {
	const queue = [...config.probeQueue];
	const counts = { spawn: 0 };
	let now = 0;

	const deps: EnsureDaemonDeps = {
		probe: () => Promise.resolve(queue.shift() ?? false),
		spawnDaemon: () => {
			counts.spawn += 1;
			for (const value of config.onSpawnPush ?? []) queue.push(value);
		},
		sleep: (ms) => {
			now += ms;
			return Promise.resolve();
		},
		now: () => now,
	};

	return { deps, counts };
}

describe("spawnDaemonProcess", () => {
	it("#given the packaged omo binary #when spawning the daemon #then the env forces Bun runtime mode", () => {
		const dir = mkdtempSync(join(tmpdir(), "lsp-daemon-spawn-env-"));
		tempDirectories.push(dir);
		const paths = daemonTestPaths(dir, "9.9.9");
		const observed: Array<{ executable: string; args: string[]; options: SpawnOptions }> = [];
		const stubChild: ChildProcess = {
			once(event: string, listener: () => void) {
				if (event === "spawn") listener();
				return stubChild;
			},
			unref() {
				return undefined;
			},
		} as unknown as ChildProcess;

		spawnDaemonProcess(paths, {
			spawn: (executable, args, options) => {
				observed.push({ executable, args: [...args], options });
				return stubChild;
			},
			// Compiled-binary style path: under the packaged runtime execPath IS the
			// omo binary, not a node interpreter, so without BUN_BE_BUN the CLI argv
			// boots a billable agent session instead of the daemon.
			resolveExecutable: () => "/opt/omo/payload/omo",
		});

		expect(observed).toHaveLength(1);
		expect(observed[0]?.executable).toBe("/opt/omo/payload/omo");
		expect(observed[0]?.options.cwd).toBe(dirname(paths.log));
		expect(observed[0]?.args).toEqual([paths.cliPath, "daemon"]);
		expect(observed[0]?.options.env).toEqual({ ...process.env, BUN_BE_BUN: "1" });
	});
});

describe("ensureDaemonRunning", () => {
	it("probes without respawning for five seconds after failed readiness, then allows recovery", async () => {
		const paths = daemonTestPaths(join(tmpdir(), "lsp-cooldown-expiry"));
		const { deps, counts } = makeHarness({ probeQueue: [] });
		const options = { readyTimeoutMs: 300, pollIntervalMs: 100 };
		await expect(ensureDaemonRunning(paths, deps, options)).rejects.toBeInstanceOf(DaemonUnreachableError);
		await expect(ensureDaemonRunning({ ...paths }, { ...deps }, options)).rejects.toBeInstanceOf(
			DaemonUnreachableError,
		);
		expect(counts.spawn).toBe(1);
		expect(deps.now()).toBe(300);

		await deps.sleep(4_999);
		await expect(ensureDaemonRunning(paths, deps, options)).rejects.toBeInstanceOf(DaemonUnreachableError);
		expect(counts.spawn).toBe(1);
		await deps.sleep(1);
		await expect(ensureDaemonRunning(paths, deps, options)).rejects.toBeInstanceOf(DaemonUnreachableError);
		expect(counts.spawn).toBe(2);
	});

	it("does not suppress another endpoint or a reachable daemon during cooldown", async () => {
		const paths = daemonTestPaths(join(tmpdir(), "lsp-cooldown-isolation"));
		const { deps, counts } = makeHarness({ probeQueue: [] });
		await expect(ensureDaemonRunning(paths, deps, { readyTimeoutMs: 0 })).rejects.toBeInstanceOf(
			DaemonUnreachableError,
		);
		const other = daemonTestPaths(join(tmpdir(), "lsp-cooldown-other"));
		await ensureDaemonRunning(other, { ...deps, probe: async () => counts.spawn > 1 });
		expect(counts.spawn).toBe(2);
		await ensureDaemonRunning(paths, { ...deps, probe: async () => true });
		await ensureDaemonRunning(paths, { ...deps, probe: async () => counts.spawn > 2 });
		expect(counts.spawn).toBe(3);
	});

	it("#given the cached Node executable was removed #when resolving the daemon launcher #then uses argv0", () => {
		const executable = resolveDaemonNodeExecutable(
			"/opt/homebrew/Cellar/node/26.5.0/bin/node",
			"/opt/homebrew/bin/node",
			(path) => path === "/opt/homebrew/bin/node",
		);

		expect(executable).toBe("/opt/homebrew/bin/node");
	});

	it("#given no absolute Node launcher remains #when resolving the daemon launcher #then uses PATH", () => {
		const executable = resolveDaemonNodeExecutable("/removed/node", "node", () => false);

		expect(executable).toBe("node");
	});

	it("#given the cached Node executable still exists #when resolving the daemon launcher #then preserves it", () => {
		const executable = resolveDaemonNodeExecutable("/runtime/node", "node", (path) => path === "/runtime/node");

		expect(executable).toBe("/runtime/node");
	});

	it("#given daemon already reachable #when ensure #then does not lock or spawn", async () => {
		const { deps, counts } = makeHarness({ probeQueue: [true] });
		await ensureDaemonRunning(PATHS, deps);
		expect(counts.spawn).toBe(0);
	});

	it("#given not running #when ensure #then spawns without owning the daemon lock and waits", async () => {
		const { deps, counts } = makeHarness({
			probeQueue: [false, false],
			onSpawnPush: [true],
		});
		await ensureDaemonRunning(PATHS, deps);
		expect(counts.spawn).toBe(1);
	});

	it("#given another candidate wins after spawn #when ensure #then authenticated polling observes it", async () => {
		const { deps, counts } = makeHarness({
			probeQueue: [false, false, true],
		});
		await ensureDaemonRunning(PATHS, deps);
		expect(counts.spawn).toBe(1);
	});

	it("#given spawn never becomes reachable #when ensure #then throws", async () => {
		const { deps, counts } = makeHarness({ probeQueue: [false, false] });
		await expect(
			ensureDaemonRunning(PATHS, deps, { readyTimeoutMs: 300, pollIntervalMs: 100 }),
		).rejects.toBeInstanceOf(DaemonUnreachableError);
		expect(counts.spawn).toBe(1);
	});

	it("#given daemon probing is pending #when startup is aborted #then ensure settles without spawning", async () => {
		const controller = new AbortController();
		const probeStarted = deferred();
		const probeRelease = deferred();
		let probeCount = 0;
		let spawnCount = 0;
		let observedSignal: AbortSignal | undefined;
		const deps: EnsureDaemonDeps = {
			probe: async (_paths, signal?: AbortSignal) => {
				probeCount += 1;
				observedSignal = signal;
				if (probeCount !== 1) return true;
				probeStarted.resolve();
				await probeRelease.promise;
				return false;
			},
			spawnDaemon: () => {
				spawnCount += 1;
			},
			sleep: () => Promise.resolve(),
			now: () => 0,
		};
		const ensure = ensureDaemonRunning(PATHS, deps, { signal: controller.signal });
		await probeStarted.promise;

		controller.abort();
		const settledBeforeProbeRelease = await settlesWithin(ensure, 100);
		probeRelease.resolve();
		const outcome = await ensure.then(
			() => null,
			(error: unknown) => error,
		);

		expect(settledBeforeProbeRelease).toBe(true);
		expect(outcome).toBeInstanceOf(Error);
		if (!(outcome instanceof Error)) throw new Error("ensure did not reject with an Error");
		expect(outcome.name).toBe("AbortError");
		expect(probeCount).toBe(1);
		expect(spawnCount).toBe(0);
		expect(observedSignal).toBe(controller.signal);
	});

	it("#given a probe is already aborted #when its socket cannot connect #then the socket error stays contained", async () => {
		const moduleUrl = new URL("../src/ensure-daemon.ts", import.meta.url).href;
		const script = `
			import { pingDaemon } from ${JSON.stringify(moduleUrl)};
			const controller = new AbortController();
			controller.abort();
			let uncaughtError;
			process.once("uncaughtException", (error) => { uncaughtError = error; });
			const value = await pingDaemon({ socket: ${JSON.stringify(PATHS.socket)} }, "test-token", 100, controller.signal);
			await new Promise((resolve) => setImmediate(resolve));
			if (value !== null) throw new Error("aborted ping returned a daemon owner");
			if (uncaughtError) throw uncaughtError;
		`;

		const child = await runBunChild(["--eval", script], { label: "aborted ping probe" });

		expect(child.code, child.stderr).toBe(0);
	});
});

function deferred(): { readonly promise: Promise<void>; resolve(): void } {
	let resolvePromise: (() => void) | undefined;
	const promise = new Promise<void>((resolve) => {
		resolvePromise = resolve;
	});
	return { promise, resolve: () => resolvePromise?.() };
}

async function settlesWithin(promise: Promise<unknown>, timeoutMs: number): Promise<boolean> {
	let timer: ReturnType<typeof setTimeout> | undefined;
	try {
		return await Promise.race([
			promise.then(
				() => true,
				() => true,
			),
			new Promise<boolean>((resolve) => {
				timer = setTimeout(() => resolve(false), timeoutMs);
				timer.unref();
			}),
		]);
	} finally {
		if (timer !== undefined) clearTimeout(timer);
	}
}
