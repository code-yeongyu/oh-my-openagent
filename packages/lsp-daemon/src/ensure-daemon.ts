import { type ChildProcess, type SpawnOptions, spawn } from "node:child_process";
import { closeSync, existsSync, mkdirSync, openSync, writeSync } from "node:fs";
import { Socket } from "node:net";
import { dirname, isAbsolute } from "node:path";
import { argv0, execPath } from "node:process";

import { authEnvelope, readAuthToken } from "./ipc-protocol.js";
import type { OwnerPing } from "./ownership.js";
import { type DaemonPaths, packagedRuntimeDefaults } from "./paths.js";
import { type DaemonRuntimeDefaults, resolveDaemonRuntime } from "./runtime-contract.js";
import { createLineDecoder, encodeJsonLine } from "./socket-jsonrpc.js";

export { InvalidRuntimeOverrideError, OMO_LSP_DAEMON_CLI, resolveDaemonRuntime } from "./runtime-contract.js";

const PROBE_TIMEOUT_MS = 2_000;
const DEFAULT_READY_TIMEOUT_MS = 5_000;
const DEFAULT_POLL_INTERVAL_MS = 100;
const FAILED_SPAWN_COOLDOWN_MS = 5_000;
const failedSpawnUntil = new Map<string, number>();

export class DaemonUnreachableError extends Error {
	constructor(socketPath: string) {
		super(`LSP daemon did not become reachable at ${socketPath}`);
		this.name = "DaemonUnreachableError";
	}
}

export interface EnsureDaemonDeps {
	probe(paths: DaemonPaths, signal?: AbortSignal): Promise<boolean>;
	spawnDaemon(paths: DaemonPaths): void;
	sleep(ms: number, signal?: AbortSignal): Promise<void>;
	now(): number;
}

export interface EnsureDaemonOptions {
	readyTimeoutMs?: number;
	pollIntervalMs?: number;
	readonly signal?: AbortSignal;
}

export async function ensureDaemonRunning(
	paths: DaemonPaths,
	deps: EnsureDaemonDeps = defaultEnsureDaemonDeps(),
	options: EnsureDaemonOptions = {},
): Promise<void> {
	const readyTimeoutMs = options.readyTimeoutMs ?? DEFAULT_READY_TIMEOUT_MS;
	const pollIntervalMs = options.pollIntervalMs ?? DEFAULT_POLL_INTERVAL_MS;
	const signal = options.signal;

	throwIfAborted(signal);
	if (await awaitWithSignal(deps.probe(paths, signal), signal)) {
		failedSpawnUntil.delete(paths.socket);
		return;
	}
	throwIfAborted(signal);
	const retryAt = failedSpawnUntil.get(paths.socket);
	if (retryAt !== undefined && deps.now() < retryAt) throw new DaemonUnreachableError(paths.socket);
	failedSpawnUntil.delete(paths.socket);
	deps.spawnDaemon(paths);
	try {
		await waitUntilReachable(paths, deps, readyTimeoutMs, pollIntervalMs, signal);
	} catch (error) {
		failedSpawnUntil.set(paths.socket, deps.now() + FAILED_SPAWN_COOLDOWN_MS);
		throw error;
	}
}

async function waitUntilReachable(
	paths: DaemonPaths,
	deps: EnsureDaemonDeps,
	readyTimeoutMs: number,
	pollIntervalMs: number,
	signal: AbortSignal | undefined,
): Promise<void> {
	const deadline = deps.now() + readyTimeoutMs;
	for (;;) {
		throwIfAborted(signal);
		if (await awaitWithSignal(deps.probe(paths, signal), signal)) return;
		if (deps.now() >= deadline) throw new DaemonUnreachableError(paths.socket);
		await awaitWithSignal(deps.sleep(pollIntervalMs, signal), signal);
	}
}

export async function probeDaemon(
	paths: DaemonPaths,
	timeoutMs: number = PROBE_TIMEOUT_MS,
	signal?: AbortSignal,
): Promise<boolean> {
	const token = readAuthToken(paths);
	if (!token) return false;
	return (await pingDaemon(paths, token, timeoutMs, signal)) !== null;
}

export function pingDaemon(
	paths: DaemonPaths,
	token: string,
	timeoutMs: number = PROBE_TIMEOUT_MS,
	signal?: AbortSignal,
): Promise<OwnerPing | null> {
	return new Promise((resolve) => {
		const socket = new Socket();
		let settled = false;
		let timer: ReturnType<typeof setTimeout> | undefined;
		const finish = (value: OwnerPing | null): void => {
			if (settled) return;
			settled = true;
			if (timer !== undefined) clearTimeout(timer);
			signal?.removeEventListener("abort", onAbort);
			socket.destroy();
			resolve(value);
		};
		const onAbort = (): void => finish(null);
		const decoder = createLineDecoder((message) => {
			finish(parsePingResponse(message));
		});
		socket.once("connect", () => {
			socket.write(
				encodeJsonLine({ jsonrpc: "2.0", id: 1, method: "omo/ping", params: { _omo: authEnvelope(token) } }),
			);
		});
		socket.on("data", (chunk) => decoder.push(chunk));
		socket.once("error", () => {
			finish(null);
		});
		timer = setTimeout(() => finish(null), timeoutMs);
		timer.unref?.();
		if (signal?.aborted) {
			onAbort();
			return;
		}
		signal?.addEventListener("abort", onAbort, { once: true });
		socket.connect(paths.socket);
	});
}

export interface SpawnDaemonProcessDeps {
	spawn: (executable: string, args: readonly string[], options: SpawnOptions) => ChildProcess;
	resolveExecutable: () => string;
}

export function spawnDaemonProcess(paths: DaemonPaths, deps: Partial<SpawnDaemonProcessDeps> = {}): void {
	mkdirSync(dirname(paths.log), { recursive: true });
	const logFd = openSync(paths.log, "a");
	try {
		const spawnDaemonChild = deps.spawn ?? spawn;
		const executable = deps.resolveExecutable?.() ?? resolveDaemonNodeExecutable();
		const child = spawnDaemonChild(executable, [paths.cliPath, "daemon"], {
			// The runtime reads its own configuration from the folder it starts in, and the daemon serves many projects.
			cwd: dirname(paths.log),
			detached: true,
			stdio: ["ignore", logFd, logFd],
			windowsHide: true,
			// Under the packaged runtime execPath is the compiled omo binary, not a
			// node interpreter; without BUN_BE_BUN it runs its embedded entrypoint, so
			// the CLI argv boots a billable agent session instead of the daemon
			// (issue #7914). Inert for node and for the bun interpreter itself.
			env: { ...process.env, BUN_BE_BUN: "1" },
		});
		child.once("spawn", () => closeSync(logFd));
		child.once("error", (error) => {
			writeSync(logFd, `[lsp-daemon] failed to spawn daemon: ${error.message}\n`);
			closeSync(logFd);
		});
		child.unref();
	} catch (error) {
		closeSync(logFd);
		throw error;
	}
}

export function resolveDaemonNodeExecutable(
	cachedExecPath: string = execPath,
	originalArgv0: string = argv0,
	pathExists: (path: string) => boolean = existsSync,
): string {
	if (pathExists(cachedExecPath)) return cachedExecPath;
	if (isAbsolute(originalArgv0) && pathExists(originalArgv0)) return originalArgv0;
	return "node";
}

export function resolveDaemonCliPath(
	env: NodeJS.ProcessEnv = process.env,
	defaults: DaemonRuntimeDefaults = packagedRuntimeDefaults(),
): string {
	return resolveDaemonRuntime(env, defaults).cliPath;
}

export function defaultEnsureDaemonDeps(): EnsureDaemonDeps {
	return {
		probe: (paths, signal) => probeDaemon(paths, PROBE_TIMEOUT_MS, signal),
		spawnDaemon: (paths) => spawnDaemonProcess(paths),
		sleep: (ms, signal) => sleepWithSignal(ms, signal),
		now: () => Date.now(),
	};
}

function sleepWithSignal(ms: number, signal: AbortSignal | undefined): Promise<void> {
	return new Promise((resolve) => {
		let settled = false;
		const finish = (): void => {
			if (settled) return;
			settled = true;
			clearTimeout(timer);
			signal?.removeEventListener("abort", finish);
			resolve();
		};
		const timer = setTimeout(finish, ms);
		if (signal?.aborted) {
			finish();
			return;
		}
		signal?.addEventListener("abort", finish, { once: true });
	});
}

function awaitWithSignal<T>(promise: Promise<T>, signal: AbortSignal | undefined): Promise<T> {
	if (!signal) return promise;
	if (signal.aborted) return Promise.reject(abortError(signal));
	return new Promise<T>((resolve, reject) => {
		let settled = false;
		const finish = (run: () => void): void => {
			if (settled) return;
			settled = true;
			signal.removeEventListener("abort", onAbort);
			run();
		};
		const onAbort = (): void => finish(() => reject(abortError(signal)));
		signal.addEventListener("abort", onAbort, { once: true });
		promise.then(
			(value) => finish(() => resolve(value)),
			(error: unknown) => finish(() => reject(error)),
		);
	});
}

function throwIfAborted(signal: AbortSignal | undefined): void {
	if (signal?.aborted) throw abortError(signal);
}

function abortError(signal: AbortSignal): Error {
	const reason = signal.reason;
	if (reason instanceof Error) return reason;
	const error = new Error(typeof reason === "string" ? reason : "daemon startup cancelled");
	error.name = "AbortError";
	return error;
}

function parsePingResponse(message: unknown): OwnerPing | null {
	if (!message || typeof message !== "object" || Array.isArray(message)) return null;
	const result = Reflect.get(message, "result");
	if (!result || typeof result !== "object" || Array.isArray(result)) return null;
	const pid = Reflect.get(result, "pid");
	const nonce = Reflect.get(result, "nonce");
	const startedAt = Reflect.get(result, "startedAt");
	const endpoint = Reflect.get(result, "endpoint");
	if (typeof pid !== "number" || typeof nonce !== "string" || typeof startedAt !== "string") return null;
	if (!endpoint || typeof endpoint !== "object" || Array.isArray(endpoint)) return null;
	const path = Reflect.get(endpoint, "path");
	const kind = Reflect.get(endpoint, "kind");
	if (typeof path !== "string") return null;
	if (kind === "windows") return { pid, nonce, startedAt, endpoint: { kind, path } };
	if (kind === "missing") return { pid, nonce, startedAt, endpoint: { kind, path } };
	const dev = Reflect.get(endpoint, "dev");
	const ino = Reflect.get(endpoint, "ino");
	if (kind === "unix" && typeof dev === "number" && typeof ino === "number") {
		return { pid, nonce, startedAt, endpoint: { kind, path, dev, ino } };
	}
	return null;
}
