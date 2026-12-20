import { type ChildProcess, spawn } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir, userInfo } from "node:os";
import * as path from "node:path";
import { join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { afterEach, describe, expect, it } from "vitest";

import { defaultEnsureDaemonDeps, ensureDaemonRunning } from "../src/ensure-daemon.js";
import { daemonPaths, packagedRuntimeDefaults } from "../src/paths.js";
import { MAX_IN_TEST_BUDGET_MS } from "../vitest.config.js";

// #15470: the shared daemon belongs to the engine processes using it. It stays up while any of them lives, and it
// ends as soon as the last one is gone, whether that one exits on its own or is killed, without waiting for the idle
// exit. The engines here are real processes asking for diagnostics of a written `.ts` file, the path every session's
// post-edit check takes.
const cli = fileURLToPath(new URL("../src/cli.ts", import.meta.url));
// A URL, not a path: a bare `D:\...` specifier is not a valid import target.
const daemonClient = pathToFileURL(fileURLToPath(new URL("../src/daemon-client.ts", import.meta.url))).href;
const directories: string[] = [];
const children = new Set<ChildProcess>();

afterEach(() => {
	for (const child of children) if (child.exitCode === null && child.signalCode === null) child.kill("SIGKILL");
	children.clear();
	for (const directory of directories.splice(0)) rmSync(directory, { recursive: true, force: true });
});

const ENGINE = `
const [mode, file] = process.argv.slice(2);
const client = await import(process.env.DAEMON_CLIENT);
async function diagnose() {
	const result = await client.callDiagnosticsViaDaemon(file, { context: client.currentRequestContext() });
	const message = result.details?.diagnostics?.[0]?.diagnostic?.message;
	process.stdout.write((result.isError ? "diagnostics failed" : message ?? "missing diagnostic") + "\\n");
}
await diagnose();
if (mode === "hold") process.stdin.on("data", () => void diagnose());
`;

// npm puts Biome on PATH. Use the test home's server instead: this test measures lease lifetime, not the
// startup of whichever language server happens to claim .ts on the machine (#17400).
function configureDiagnostics(home: string) {
	const server = fileURLToPath(new URL("../../lsp-core/src/lsp/fixtures/workspace-edit-server.mjs", import.meta.url));
	const scenario = join(home, "scenario.json");
	const command = [process.execPath, server, scenario, join(home, "events.jsonl")];
	const range = { start: { line: 0, character: 0 }, end: { line: 0, character: 1 } };
	const diagnostics = [{ message: "served", severity: 1, range }];
	writeFileSync(scenario, JSON.stringify({ capabilities: { diagnosticProvider: {} }, diagnostics }));
	const config = join(home, ".codex");
	mkdirSync(config);
	const lsp = { fixture: { command, extensions: [".ts"] } };
	writeFileSync(join(config, "lsp-client.json"), JSON.stringify({ lsp }));
}

function setup() {
	const root = mkdtempSync(join(tmpdir(), "lsp-last-engine-"));
	directories.push(root);
	const project = join(root, "project");
	const home = join(root, "home");
	mkdirSync(home, { recursive: true });
	mkdirSync(project, { recursive: true });
	configureDiagnostics(home);
	const file = join(project, "mod.ts");
	writeFileSync(file, "export const value: number = 1;\n");
	const engine = join(root, "engine.mjs");
	writeFileSync(engine, ENGINE);
	const env: NodeJS.ProcessEnv = {
		...process.env,
		HOME: home,
		USERPROFILE: home,
		OMO_LSP_DAEMON_DIR: join(root, "daemon"),
		OMO_LSP_DAEMON_CLI: cli,
		OMO_LSP_DAEMON_VERSION: "last-engine-test",
		DAEMON_CLIENT: daemonClient,
		BUN_BE_BUN: "1",
	};
	// The daemon and the engines resolve their endpoint from their own `os.homedir()`, which is `home` under this env
	// (HOME on Unix, USERPROFILE on Windows, where the pipe name hashes the home directory). Resolve it the same way
	// here, not from this process's home, or the test waits on a pipe nobody listens on.
	const paths = daemonPaths(env, packagedRuntimeDefaults(), {
		platform: process.platform,
		homedir: () => home,
		tmpdir,
		getuid: () => (typeof process.getuid === "function" ? process.getuid() : undefined),
		username: () => userInfo().username,
		path,
	});
	return { project, file, engine, env, paths };
}

function track(child: ChildProcess): ChildProcess {
	children.add(child);
	return child;
}

function exited(child: ChildProcess): Promise<number | null> {
	return new Promise((resolve) => child.once("exit", (code) => resolve(code)));
}

function nextLine(child: ChildProcess): Promise<string> {
	return new Promise((resolve, reject) => {
		let buffered = "";
		const onEnd = () => reject(new Error("engine closed stdout before answering"));
		const onData = (chunk: Buffer): void => {
			buffered += chunk.toString("utf8");
			const newline = buffered.indexOf("\n");
			if (newline < 0) return;
			child.stdout?.off("data", onData);
			child.stdout?.off("end", onEnd);
			resolve(buffered.slice(0, newline));
		};
		child.stdout?.once("end", onEnd);
		child.stdout?.on("data", onData);
	});
}

describe("daemon lifetime follows its engines", () => {
	it("#given two engines on one daemon #when one exits #then the daemon serves the other #and when the last is killed #then the daemon exits", async () => {
		const deadline = Date.now() + MAX_IN_TEST_BUDGET_MS;
		const bounded = <T>(promise: Promise<T>, what: string | (() => string)): Promise<T> =>
			Promise.race([
				promise,
				new Promise<T>((_, reject) =>
					setTimeout(
						() => reject(new Error(`waited for ${typeof what === "string" ? what : what()}, never happened`)),
						deadline - Date.now(),
					).unref(),
				),
			]);
		const { project, file, engine, env, paths } = setup();

		let daemon: ChildProcess | undefined;
		await bounded(
			ensureDaemonRunning(
				paths,
				{
					...defaultEnsureDaemonDeps(),
					spawnDaemon: () => {
						daemon = track(spawn("bun", [cli, "daemon"], { env, stdio: "ignore", windowsHide: true }));
					},
				},
				{ readyTimeoutMs: MAX_IN_TEST_BUDGET_MS },
			),
			() =>
				`the daemon to come up at ${paths.socket} (daemon ${daemon === undefined ? "not spawned" : `exit code ${daemon.exitCode}, signal ${daemon.signalCode}`})`,
		);
		if (daemon === undefined) throw new Error("the daemon was not spawned by this test");
		const daemonExit = exited(daemon);

		const holder = track(
			spawn("bun", [engine, "hold", file], {
				cwd: project,
				env,
				stdio: ["pipe", "pipe", "inherit"],
				windowsHide: true,
			}),
		);
		expect(await bounded(nextLine(holder), "the holding engine's first answer")).toBe("served");

		const passer = track(
			spawn("bun", [engine, "once", file], {
				cwd: project,
				env,
				stdio: ["ignore", "pipe", "inherit"],
				windowsHide: true,
			}),
		);
		const passerExit = exited(passer);
		expect(await bounded(nextLine(passer), "the passing engine's answer")).toBe("served");
		expect(await bounded(passerExit, "the passing engine to exit on its own")).toBe(0);

		const again = nextLine(holder);
		holder.stdin?.write("again\n");
		expect(await bounded(again, "the holding engine's answer after the other left")).toBe("served");
		expect(daemon.exitCode).toBeNull();

		holder.kill("SIGKILL");
		expect(await bounded(daemonExit, "the daemon to exit after its last engine was killed")).toBe(0);
	});
});
