import { afterEach, describe, expect, setDefaultTimeout, test } from "bun:test"
import { existsSync, mkdirSync, mkdtempSync, readdirSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"

import { processTree } from "../../../../test-support/live-process-tree"
import { removeTree } from "../../../../test-support/remove-tree"
import { loadSenpiBarrel, senpiEnsureHost } from "../lazy/senpi-barrel"
import { createHostGenerationView } from "../runners/rpc-host/generation-view"
import { hostDaemonDir } from "../runners/rpc-host/host-daemon-dir"
import { HostSessionClient } from "../runners/rpc-host/session-client"
import { probeWithEngine } from "../runners/rpc-host/session-transport"
import { resolveContext } from "./context"
import { NO_HOST_ENDPOINT } from "./host-session"
import { endHostSessionChild } from "./host-session-end"
import { hostSessionRecordInput } from "./__fixtures__/host-session-fakes"
import { settings } from "../manager/__fixtures__/manager-fakes"
import { cleanupProjects, seedRecord, tempStore } from "./__fixtures__/lifecycle-fakes"
import { isProcessAlive, teardownSupervisedHost, waitForExit } from "./__fixtures__/supervised-host-teardown"

const BUDGET_MS = 45_000
setDefaultTimeout(BUDGET_MS)

// macOS refuses a socket path over 103 bytes, and its runners' temp dir for a test run (/var/folders/.../T/omo-test-run-*)
// takes 68 of them. Checked on every platform, so that Linux catches a path only macOS would refuse.
const MAX_SOCKET_BYTES_BELOW_TMPDIR = 103 - 68

const cleanups: Array<() => Promise<void> | void> = []

afterEach(async () => {
  for (const fn of cleanups.splice(0).reverse()) await fn()
  const baseTmp = tmpdir()
  for (const entry of readdirSync(baseTmp)) {
    if (entry.startsWith("senpi-rpc-host-internal-") || entry.startsWith("senpi-rpc-host-locks-")) {
      rmSync(join(baseTmp, entry), { recursive: true, force: true })
    }
  }
  cleanupProjects()
})

async function startSupervisedHost(prefix: string, baseDir: string = tmpdir(), registerCleanup = true) {
  const barrel = await loadSenpiBarrel()
  const root = mkdtempSync(join(baseDir, prefix))
  const home = join(root, "home")
  const agentDir = join(root, "agent")
  const workDir = join(root, "work")
  const hostTmp = join(root, "tmp")
  const socket = join(root, "rpc.sock")
  const belowTmpdir = Buffer.byteLength(socket) - Buffer.byteLength(tmpdir())
  if (belowTmpdir > MAX_SOCKET_BYTES_BELOW_TMPDIR)
    throw new Error(`${socket} would be too long for macOS: ${belowTmpdir} bytes below the temp dir`)
  mkdirSync(home, { recursive: true })
  mkdirSync(agentDir, { recursive: true, mode: 0o700 })
  mkdirSync(workDir, { recursive: true })
  mkdirSync(hostTmp, { recursive: true })
  mkdirSync(join(root, "sessions"), { recursive: true })

  const ensured = await senpiEnsureHost()({
    socket,
    agentDir,
    hostArgs: ["--no-extensions"],
    env: {
      PATH: process.env["PATH"] ?? "",
      HOME: home,
      TMPDIR: hostTmp,
      TEMP: hostTmp,
      TMP: hostTmp,
      SENPI_CODING_AGENT_DIR: agentDir,
      BUN_RUNTIME_TRANSPILER_CACHE_PATH: "0",
    },
  })

  const teardown = async (stuck?: { readonly stopMs: number; readonly exitMs: number }): Promise<void> => {
    await teardownSupervisedHost({
      root,
      agentDir,
      socket,
      ensuredPid: ensured.pid,
      release: ensured.release,
      stopHost: (options) =>
        barrel.stopHost({ ...options, ...(stuck === undefined ? {} : { timeoutMs: stuck.stopMs }) }),
      ...(stuck === undefined ? {} : { timeoutMs: stuck.exitMs }),
    })
  }

  if (registerCleanup) cleanups.push(() => teardown())

  const probed = await probeWithEngine(socket, agentDir)
  if (probed?.instanceId === undefined) throw new Error("expected supervised host probe to report instanceId")
  return { root, agentDir, workDir, socket, instanceId: probed.instanceId, ensuredPid: ensured.pid, teardown }
}

describe.skipIf(process.platform === "win32")(
  "endHostSessionChild against a real supervised task host (#17632)",
  () => {
    test("#given a real supervised host with generations/<instanceId> on disk #when a child session already closed on that same serving generation #then endHostSessionChild confirms ended via same-connection identity + list_sessions", async () => {
      // given
      const { root, agentDir, workDir, socket, instanceId } = await startSupervisedHost("sup-17632-")
      const sessionPath = join(root, "sessions", "child.jsonl")

      // Prove this is a real supervised host: <daemonDir>/generations/<instanceId> MUST exist on disk.
      const genDir = join(hostDaemonDir(agentDir, socket), "generations", instanceId)
      expect(existsSync(genDir)).toBe(true)

      const client = new HostSessionClient({ socketPath: socket, keyRoot: agentDir })
      const opened = await client.open({
        sessionPath,
        cwd: workDir,
        kind: "worker",
        context: {},
        retainOnDisconnect: true,
        autoTitle: false,
      })
      expect(opened.instanceId).toBe(instanceId)
      await client.closeConfirmed()

      const store = tempStore()
      const taskId = "st_17632a01"
      seedRecord(store, {
        ...hostSessionRecordInput(taskId, {
          socket,
          instance_id: instanceId,
          routing_id: opened.sessionId,
          session_path: sessionPath,
        }),
        status: "running",
        residency_state: "resident",
      })
      const record = store.load(taskId)
      if (record === null) throw new Error(`missing seeded record ${taskId}`)

      const context = resolveContext({
        store,
        registry: { get: () => undefined, entries: () => [], forget: () => undefined, hasPendingSends: () => false },
        config: settings({ default_concurrency: 2, max_depth: 1 }),
        hostEndpoint: NO_HOST_ENDPOINT,
        hostKeyRoot: agentDir,
        hostGenerationView: createHostGenerationView(agentDir),
      })

      // when
      const result = await endHostSessionChild(context, record)

      // then
      expect(result).toEqual({ kind: "ended", via: "not_listed" })
    })

    test("#given a real supervised host serving a newer generation while a predecessor generation directory still exists #when endHostSessionChild runs for the predecessor record #then it stays conservative (generation_cannot_cancel)", async () => {
      // given
      const { root, agentDir, socket } = await startSupervisedHost("sup-17632-pred-")
      const predecessorId = "predecessor-gen-still-draining"
      mkdirSync(join(hostDaemonDir(agentDir, socket), "generations", predecessorId), { recursive: true })

      const store = tempStore()
      const taskId = "st_17632a02"
      seedRecord(store, {
        ...hostSessionRecordInput(taskId, {
          socket,
          instance_id: predecessorId,
          routing_id: "route-old",
          session_path: join(root, "sessions", "old-child.jsonl"),
        }),
        status: "running",
        residency_state: "resident",
      })
      const record = store.load(taskId)
      if (record === null) throw new Error(`missing seeded record ${taskId}`)

      const context = resolveContext({
        store,
        registry: { get: () => undefined, entries: () => [], forget: () => undefined, hasPendingSends: () => false },
        config: settings({ default_concurrency: 2, max_depth: 1 }),
        hostEndpoint: NO_HOST_ENDPOINT,
        hostKeyRoot: agentDir,
        hostGenerationView: createHostGenerationView(agentDir),
      })

      // when
      const result = await endHostSessionChild(context, record)

      // then
      expect(result).toEqual({ kind: "not_ended", reason: "generation_cannot_cancel" })
    })

    test("#given a host started with a runtime flag, whose real worker is stuck #when torn down #then teardown names the worker and nothing is left once it exits (#17676)", async () => {
      // given
      // Short names: the host's socket sits two levels down, and macOS allows a socket path of 103 bytes.
      const scratch = mkdtempSync(join(tmpdir(), "s-"))
      cleanups.push(() => removeTree(scratch))
      const flags = [...process.execArgv]
      if (flags.length === 0) process.execArgv.push("--smol")
      const host = await startSupervisedHost("h-", scratch, false).finally(() => {
        process.execArgv.splice(0, process.execArgv.length, ...flags)
      })
      const processes = processTree([host.ensuredPid])
      const engines = processes.filter((entry) => entry.command.includes("--multi-session"))
      const worker = engines.find((entry) => !engines.some((other) => other.ppid === entry.pid))
      if (worker === undefined) throw new Error("the host has no worker process")
      cleanups.push(async () => {
        for (const entry of processes) if (isProcessAlive(entry.pid)) process.kill(entry.pid, "SIGKILL")
        await waitForExit(processes)
      })
      // Since senpi#9472 the supervisor starts the worker directly, without a copy of the CLI that waits for it.
      expect(engines).toHaveLength(1)
      process.kill(worker.pid, "SIGSTOP")

      // when
      const outcome = await host.teardown({ stopMs: 2_000, exitMs: 500 }).then(
        () => "removed the root",
        (error: unknown) => String(error),
      )
      process.kill(worker.pid, "SIGCONT")
      await waitForExit([worker])
      if (existsSync(host.root) && outcome !== "removed the root") await host.teardown()

      // then
      expect(readdirSync(scratch, { recursive: true })).toEqual([])
      expect(outcome).toContain(`pid=${worker.pid} cmd=${worker.command}`)
    })
  },
)
