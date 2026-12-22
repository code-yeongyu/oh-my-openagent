import { afterEach, describe, expect, setDefaultTimeout, test } from "bun:test"
import { spawn } from "node:child_process"
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"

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
import {
  collectSupervisedHostPids,
  isProcessAlive,
  teardownSupervisedHost,
  waitForPidsExit,
} from "./__fixtures__/supervised-host-teardown"

const BUDGET_MS = 45_000
setDefaultTimeout(BUDGET_MS)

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

  const teardown = async (): Promise<void> => {
    await teardownSupervisedHost({
      root,
      agentDir,
      socket,
      ensuredPid: ensured.pid,
      release: ensured.release,
      stopHost: (options) => barrel.stopHost(options),
    })
  }

  if (registerCleanup) cleanups.push(teardown)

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

    test("#given a real supervised host whose supervisor exits while host-child.pid is still shutting down #when teardown runs #then it waits for host-child.pid to exit and leaves the scratch temp dir empty (#17676)", async () => {
      // given
      const scratchTmp = mkdtempSync(join(tmpdir(), "sup-17676-check-"))
      cleanups.push(() => removeTree(scratchTmp))

      const host = await startSupervisedHost("sup-17632-pred-", scratchTmp, false)
      const daemonDir = hostDaemonDir(host.agentDir, host.socket)
      const genDir = join(daemonDir, "generations", host.instanceId)
      const hostPidRaw = JSON.parse(readFileSync(join(genDir, "host.pid"), "utf8")) as { pid?: number }
      const childPidRaw = JSON.parse(readFileSync(join(genDir, "host-child.pid"), "utf8")) as { pid?: number }
      const supPid = hostPidRaw.pid
      const childPid = childPidRaw.pid
      if (typeof supPid !== "number" || typeof childPid !== "number") {
        throw new Error(`expected numeric host.pid (${String(supPid)}) and host-child.pid (${String(childPid)})`)
      }

      const discovered = collectSupervisedHostPids(daemonDir, [host.ensuredPid])
      expect(discovered).toContain(supPid)
      expect(discovered).toContain(childPid)

      process.kill(childPid, "SIGSTOP")
      process.kill(supPid, "SIGKILL")

      // when
      const teardownPromise = host.teardown()
      try {
        await waitForPidsExit([supPid], 5_000)
        process.kill(childPid, "SIGCONT")
        await teardownPromise
      } finally {
        if (isProcessAlive(childPid)) {
          try {
            process.kill(childPid, "SIGCONT")
          } catch {}
          try {
            process.kill(childPid, "SIGKILL")
          } catch {}
          await waitForPidsExit([childPid], 5_000)
        }
      }

      // then
      expect(isProcessAlive(supPid)).toBe(false)
      expect(isProcessAlive(childPid)).toBe(false)
      expect(readdirSync(scratchTmp)).toEqual([])
    })

    test("#given a child process that ignores stop past waitForPidsExit limit #when waited #then waitForPidsExit fails loudly with its pid and command (#17676)", async () => {
      // given
      const child = spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)"], { stdio: "ignore" })
      if (child.pid === undefined) throw new Error("expected stubborn child pid")
      const pid = child.pid

      try {
        // when
        const error = await waitForPidsExit([pid], 60).catch((caught: unknown) => caught)

        // then
        expect(error).toBeInstanceOf(Error)
        expect(String(error)).toContain(`pid=${pid}`)
        expect(String(error)).toContain("cmd=")
      } finally {
        try {
          process.kill(pid, "SIGKILL")
        } catch {}
        await waitForPidsExit([pid], 5_000)
      }
    })
  },
)
