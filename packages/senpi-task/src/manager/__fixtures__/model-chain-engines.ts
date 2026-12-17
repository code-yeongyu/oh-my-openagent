import { type ChildProcess, spawn } from "node:child_process"
import { copyFileSync, mkdirSync, writeFileSync } from "node:fs"
import { join } from "node:path"
import { Transform } from "node:stream"
import { StringDecoder } from "node:string_decoder"
import { fileURLToPath } from "node:url"

import { removeTree } from "../../../../../test-support/remove-tree"
import { RpcHostRunner } from "../../runners/rpc-host"
import { HostSessionClient } from "../../runners/rpc-host/session-client"
import { shortSocketDir } from "../../runners/rpc-host/short-socket-dir.test-support"
import { buildRpcSpawn } from "../../runners/rpc/spawn"
import { RpcProcessRunner } from "../../runners/rpc-process"
import { createRpcManagedRunner } from "../runner"
import type { ManagedRunner } from "../types"
import type { ProviderCall, Step } from "./model-chain-answers"
import { ENGINE_MODELS, startHttpProviders } from "./model-chain-http"

const HOST_READY_LINE = "senpi rpc listening on"
const HOST_READY_TIMEOUT_MS = 30_000
// #12638: a process child gets its designated chain by `set_retry_fallback` within a deadline (10 s by default),
// and past it the first prompt goes out on the engine's own fallback settings, which here name the parent's
// model. A loaded host that took longer to start the child recorded that extra call. The cases run with a 60 s
// timeout, so the chain gets nearly all of it: they wait for the engine's answer instead of racing a window.
const CHAIN_DEADLINE_MS = 50_000

export type EngineRunnerKind = "process" | "host"

export type EngineInput = {
  readonly root: string
  readonly settingsPath: string
  readonly scripts: Readonly<Record<string, readonly Step[]>>
  /** Capabilities the per-child engine's `get_protocol_info` answer drops: the real engine as an older one. */
  readonly hiddenCapabilities?: readonly string[]
}

export type EngineRunner = {
  readonly runner: ManagedRunner
  readonly calls: readonly ProviderCall[]
  stop(): Promise<void>
}

/** The engine's own agent dir: its `settings.json` is the user's settings file as that engine reads it. */
export function engineAgentDir(root: string, kind: EngineRunnerKind): string {
  return join(root, `${kind}-agent`)
}

/** A real senpi engine outside the test process: a per-child process, or a socket host's session. */
export async function startEngineRunner(kind: EngineRunnerKind, input: EngineInput): Promise<EngineRunner> {
  const home = join(input.root, "home")
  const agentDir = engineAgentDir(input.root, kind)
  mkdirSync(home, { recursive: true })
  // #12131: the senpi host refuses a group/other-writable agent dir
  // (`key_publication_failed: unsafe_key_record`), so pin the mode explicitly
  // instead of inheriting the process umask (0002 hosts failed 5/13).
  mkdirSync(agentDir, { recursive: true, mode: 0o700 })
  const providers = startHttpProviders(input.scripts)
  copyFileSync(input.settingsPath, join(agentDir, "settings.json"))
  writeFileSync(join(agentDir, "models.json"), providers.modelsJson)
  writeFileSync(
    join(agentDir, "auth.json"),
    JSON.stringify(
      Object.fromEntries(
        Object.keys(ENGINE_MODELS).map((provider) => [provider, { type: "api_key", key: "test-key" }]),
      ),
    ),
    { mode: 0o600 },
  )
  const env = {
    PATH: process.env["PATH"] ?? "",
    HOME: home,
    SENPI_CODING_AGENT_DIR: agentDir,
    BUN_RUNTIME_TRANSPILER_CACHE_PATH: "0",
  }
  try {
    const engine =
      kind === "process"
        ? processEngine(env, input.hiddenCapabilities ?? [])
        : await hostEngine(input.root, env, agentDir)
    return {
      runner: engine.runner,
      calls: providers.calls,
      stop: async () => {
        await engine.stop()
        await providers.stop()
      },
    }
  } catch (error) {
    await providers.stop()
    throw error
  }
}

type Engine = Omit<EngineRunner, "calls">

function processEngine(env: Readonly<Record<string, string>>, hiddenCapabilities: readonly string[]): Engine {
  const children: ChildProcess[] = []
  const warnings: string[] = []
  const runner = new RpcProcessRunner({
    modelAdmission: async () => {},
    fallbackChainDeadlineMs: CHAIN_DEADLINE_MS,
    onWarning: (message) => {
      warnings.push(message)
    },
    buildSpawn: (spec) => buildRpcSpawn(spec, { parentEnv: env, resolveSenpiExecutable: () => null }),
    spawnChild: (descriptor) => {
      const child = spawn(descriptor.command, [...descriptor.args], {
        cwd: descriptor.cwd,
        env: descriptor.env,
        stdio: ["pipe", "pipe", "pipe"],
      })
      children.push(child)
      if (hiddenCapabilities.length > 0 && child.stdout !== null) {
        Object.defineProperty(child, "stdout", { value: child.stdout.pipe(withoutCapabilities(hiddenCapabilities)) })
      }
      return child
    },
  })
  return {
    runner: createRpcManagedRunner(runner),
    stop: async () => {
      await runner.settleTeardowns()
      // A finished child stays resident; it must be gone before the world's directories are removed.
      await Promise.all(children.splice(0).map(stopChild))
      // A chain that was not applied makes any model-call assertion meaningless, so it fails the case by name.
      if (warnings.length > 0) throw new Error(`process runner warned: ${warnings.join("; ")}`)
    },
  }
}

/** Rewrites each `get_protocol_info` response line without `hidden`; every other line passes unchanged. */
export function withoutCapabilities(hidden: readonly string[]): Transform {
  let pending = ""
  const decoder = new StringDecoder("utf8")
  const rewrite = (line: string): string => {
    try {
      const frame: unknown = JSON.parse(line)
      if (typeof frame !== "object" || frame === null || Reflect.get(frame, "command") !== "get_protocol_info")
        return line
      const data: unknown = Reflect.get(frame, "data")
      if (typeof data !== "object" || data === null) return line
      const capabilities: unknown = Reflect.get(data, "capabilities")
      if (!Array.isArray(capabilities)) return line
      return JSON.stringify({
        ...frame,
        data: { ...data, capabilities: capabilities.filter((entry) => !hidden.includes(entry)) },
      })
    } catch {
      return line
    }
  }
  return new Transform({
    transform(chunk: Buffer, _encoding, done) {
      pending += decoder.write(chunk)
      const lines = pending.split("\n")
      pending = lines.pop() ?? ""
      done(null, lines.map((line) => `${rewrite(line)}\n`).join(""))
    },
    flush(done) {
      const rest = pending + decoder.end()
      done(null, rest.length > 0 ? rewrite(rest) : "")
    },
  })
}

export type SocketHost = {
  readonly socket: string
  readonly pid: number
  stop(): Promise<void>
}

/**
 * A real multi-session senpi host process listening on a short socket, with no skills and, unless `discovery` is
 * "on", no extensions.
 */
export async function startSocketHost(
  root: string,
  engineEnv: Readonly<Record<string, string>>,
  discovery: "on" | "off" = "off",
): Promise<SocketHost> {
  // A socket host advertises `extension_events` (a capability omo requires of a task host) only for this client set.
  // The host's own temp files (its per-user RPC host lock dir among them) stay in this test's root, never the
  // machine's shared temp dir. Windows resolves TEMP/TMP rather than TMPDIR.
  const hostTmp = join(root, "host-tmp")
  mkdirSync(hostTmp, { recursive: true })
  const env = {
    ...engineEnv,
    TMPDIR: hostTmp,
    TEMP: hostTmp,
    TMP: hostTmp,
    SENPI_RPC_CLIENT_CAPABILITIES: "extension_events",
  }
  const { dir: socketDir, socket } = shortSocketDir("model-chain-host", "h.sock")
  const rpcEntry = fileURLToPath(import.meta.resolve("@code-yeongyu/senpi/rpc-entry"))
  const host = spawn(
    process.execPath,
    [
      rpcEntry,
      "--listen",
      socket,
      "--session-runtime",
      "in-process",
      ...(discovery === "on" ? [] : ["--no-extensions"]),
      "--no-skills",
    ],
    { cwd: root, env, stdio: ["ignore", "ignore", "pipe"] },
  )
  const stop = async () => {
    await stopChild(host)
    await removeTree(socketDir)
  }
  try {
    await hostListening(host)
  } catch (error) {
    await stop()
    throw error
  }
  return { socket, pid: host.pid ?? 0, stop }
}

async function hostEngine(
  root: string,
  engineEnv: Readonly<Record<string, string>>,
  agentDir: string,
): Promise<Engine> {
  const { socket, pid, stop } = await startSocketHost(root, engineEnv)
  const clients: HostSessionClient[] = []
  const runner = new RpcHostRunner({
    createClient: (socketPath, _taskId, keyRoot) => {
      const client = new HostSessionClient({ socketPath, keyRoot })
      clients.push(client)
      return client
    },
    policy: "upgrade",
    // As in production, the runner's agent dir is the one its host was launched in (and wrote its launch key to).
    agentDir,
    env: {},
    heartbeatIntervalMs: 60_000,
    closeGraceMs: 50,
    modelAdmission: () => Promise.resolve(),
    storeDir: join(root, "host-store"),
    shardResolver: () => ({
      socket,
      shard: { kind: "p", key: "0000000000000000", ownerSessionId: "root-0", inherited: false },
      root: "primary",
    }),
    ownHostSocket: () => undefined,
    insideHost: () => false,
    onNotice: () => undefined,
    shardEvents: {},
    ensureDaemon: () =>
      Promise.resolve({ action: "reuse", reason: "compatible", socket, pid, reused: true, upgradeable: true }),
  })
  return {
    runner: createRpcManagedRunner(runner),
    stop: async () => {
      await runner.settleTeardowns()
      // Detached first: a session whose host vanished under it recovers by re-admitting its store.
      for (const client of clients.splice(0)) await client.detach()
      await stop()
    },
  }
}

function hostListening(host: ChildProcess): Promise<void> {
  const { promise, resolve, reject } = Promise.withResolvers<void>()
  let stderr = ""
  const timer = setTimeout(
    () => reject(new Error(`senpi host did not listen within ${HOST_READY_TIMEOUT_MS} ms: ${stderr}`)),
    HOST_READY_TIMEOUT_MS,
  )
  host.stderr?.on("data", (chunk: Buffer) => {
    stderr += chunk.toString()
    if (stderr.includes(HOST_READY_LINE)) resolve()
  })
  host.once("exit", (code) => reject(new Error(`senpi host exited (${code}) before listening: ${stderr}`)))
  return promise.finally(() => clearTimeout(timer))
}

async function stopChild(host: ChildProcess): Promise<void> {
  if (host.exitCode !== null || host.signalCode !== null) return
  const exited = new Promise<void>((resolve) => host.once("exit", () => resolve()))
  host.kill("SIGTERM")
  await exited
}
