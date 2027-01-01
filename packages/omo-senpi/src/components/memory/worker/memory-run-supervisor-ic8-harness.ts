import { spawn, type ChildProcess } from "node:child_process"
import { existsSync, realpathSync } from "@oh-my-opencode/memory-core/fs"
import { mkdir, mkdtemp, readFile, writeFile } from "@oh-my-opencode/memory-core/fs"
import { tmpdir } from "node:os"
import { dirname, join } from "node:path"
import { fileURLToPath } from "node:url"
import { rmEfaultTolerant } from "../teardown.test-support"
import { waitForRecordedRunProcesses } from "./supervisor-cleanup.test-support"
import { createMemoryRunSupervisorIc8ExitResources } from "./memory-run-supervisor-ic8-exit-resources"
import {
  processGroupIsAlive,
  terminateProcessGroup,
  validateProcessGroupPid,
} from "./memory-run-supervisor-ic8-process-groups"
import { advanceTestClock, createTestClock, waitForFilesystemState } from "./supervisor-test-signals"

export const IC8_WAIT_MS = 60_000
export const IC8_PLATFORMS = ["posix", "win32"] as const

export function createMemoryRunSupervisorIc8Harness() {
  const moduleDir = fileURLToPath(new URL(".", import.meta.url))
  const supervisorPath = join(moduleDir, "memory-run-supervisor.ts")
  const childFixture = join(moduleDir, "__fixtures__", "supervisor-child.ts")
  const taskkillFixture = join(moduleDir, "__fixtures__", "supervisor-taskkill.ts")
  const roots: string[] = []
  const cleanedRunRoots = new Set<string>()
  const liveProcesses = new Set<number>()
  const exitResources = createMemoryRunSupervisorIc8ExitResources(IC8_WAIT_MS)

  const waitForPath = async (path: string, timeoutMs = IC8_WAIT_MS) => {
    await waitForFilesystemState(dirname(path), () => (existsSync(path) ? true : undefined), timeoutMs, path)
  }

  const makeRun = async (
    mode: "inspect" | "graceful" | "stubborn" | "with-grandchild" | "with-stubborn-grandchild" | "release-exit",
  ) => {
    const runDir = realpathSync.native(await mkdtemp(join(tmpdir(), "memory-run-supervisor-ic8-")))
    roots.push(runDir)
    await mkdir(runDir, { recursive: true, mode: 0o700 })
    const clockPath = await createTestClock(runDir, 1_000)
    const { port, childExited, exitSocketAccepted } = await exitResources.openServer()
    await writeFile(
      join(runDir, "ledger.json"),
      `${JSON.stringify({ version: 1, runId: "run-ic8", kind: "reflection" })}\n`,
    )
    await writeFile(
      join(runDir, "launch.json"),
      `${JSON.stringify({
        version: 1,
        runId: "run-ic8",
        kind: "reflection",
        memoryRoot: runDir,
        command: process.execPath,
        args: [childFixture, mode, runDir],
        cwd: runDir,
        env: {
          ...process.env,
          OMO_MEMORY_SUPERVISOR_EXIT_PORT: String(port),
        },
        hardDeadlineAt: 2_000,
        terminationGraceMs: 1_000,
        maxOutputBytes: 65_536,
        stdoutPath: join(runDir, "child-stdout.log"),
        stderrPath: join(runDir, "child-stderr.log"),
      })}\n`,
      { mode: 0o600 },
    )
    return { runDir, clockPath, childExited, exitSocketAccepted }
  }

  const launchSupervisor = (
    runDir: string,
    clockPath: string,
    platform: (typeof IC8_PLATFORMS)[number],
    entry = supervisorPath,
    extraEnv: NodeJS.ProcessEnv = {},
  ): ChildProcess => {
    const child = spawn(process.execPath, [entry, runDir], {
      detached: true,
      stdio: "ignore",
      windowsHide: true,
      env: {
        ...process.env,
        OMO_MEMORY_SUPERVISOR_ALLOW_TEST_SEAMS: "1",
        OMO_MEMORY_SUPERVISOR_PLATFORM: platform,
        OMO_MEMORY_SUPERVISOR_CLOCK_PATH: clockPath,
        OMO_MEMORY_SUPERVISOR_TASKKILL_COMMAND: JSON.stringify([process.execPath, taskkillFixture]),
        OMO_MEMORY_SUPERVISOR_TASKKILL_RUN_DIR: runDir,
        ...(process.platform === "win32" && platform === "posix"
          ? {
              OMO_MEMORY_SUPERVISOR_POSIX_SIGNAL_COMMAND: JSON.stringify([process.execPath, taskkillFixture]),
            }
          : {}),
        ...extraEnv,
      },
    })
    if (child.pid !== undefined) liveProcesses.add(child.pid)
    return child
  }

  const waitForExit = (child: ChildProcess): Promise<{ code: number | null; signal: NodeJS.Signals | null }> =>
    new Promise((resolve, reject) => {
      const cleanup = () => {
        exitResources.clearTrackedTimeout(timeout)
        child.off("error", onError)
        child.off("close", onClose)
      }
      const onError = (error: Error) => {
        cleanup()
        reject(error)
      }
      const onClose = (code: number | null, signal: NodeJS.Signals | null) => {
        cleanup()
        if (child.pid !== undefined) liveProcesses.delete(child.pid)
        resolve({ code, signal })
      }
      const timeout = setTimeout(() => {
        cleanup()
        reject(new Error(`waited ${IC8_WAIT_MS}ms for process exit`))
      }, IC8_WAIT_MS)
      exitResources.trackTimeout(timeout)
      child.once("error", onError)
      child.once("close", onClose)
    })

  const ledgerChildProcessGroups = async () => {
    const groups = new Set<number>()
    for (const runDir of roots) {
      if (cleanedRunRoots.has(runDir)) continue
      const ledger = JSON.parse(await readFile(join(runDir, "ledger.json"), "utf8")) as { readonly childPid?: number }
      if (ledger.childPid !== undefined) {
        groups.add(validateProcessGroupPid(ledger.childPid))
      }
    }
    return groups
  }
  const cleanupRunResources = async () => {
    const deadline = Date.now() + 5_000
    let cleanupError: Error | undefined
    const groups = new Set(liveProcesses)
    let ledgerGroups = new Set<number>()
    try {
      ledgerGroups = await ledgerChildProcessGroups()
    } catch (error) {
      cleanupError = asError(error)
    }
    if (exitResources.hasConnectedSockets()) {
      for (const pid of ledgerGroups) groups.add(pid)
    }
    for (const pid of groups) {
      if (!processGroupIsAlive(pid)) continue
      try {
        await terminateProcessGroup(pid)
      } catch (error) {
        if (!(error instanceof Error) || !("code" in error) || error.code !== "ESRCH") {
          cleanupError ??= asError(error)
        }
      }
    }
    liveProcesses.clear()
    try {
      const { forcedSocketDestructions } = await exitResources.cleanup()
      if (forcedSocketDestructions > 0) {
        cleanupError ??= new Error(`forced ${forcedSocketDestructions} model socket cleanup(s)`)
      }
    } catch (error) {
      cleanupError ??= asError(error)
    }
    for (const pid of groups) {
      try {
        await waitForProcessGroupExit(pid, deadline)
      } catch (error) {
        cleanupError ??= asError(error)
      }
    }
    try {
      await waitForRecordedRunProcesses(
        roots.filter((root) => !cleanedRunRoots.has(root)),
        deadline,
      )
    } catch (error) {
      cleanupError ??= asError(error)
    }
    for (const runDir of roots) cleanedRunRoots.add(runDir)
    if (cleanupError !== undefined) throw cleanupError
  }

  const waitForProcessGroupExit = async (pid: number, deadline: number) => {
    if (!processGroupIsAlive(pid)) return
    let interval: ReturnType<typeof setInterval> | undefined
    try {
      await exitResources.waitBounded(
        new Promise<void>((resolve) => {
          interval = setInterval(() => {
            if (processGroupIsAlive(pid)) return
            clearInterval(interval)
            interval = undefined
            resolve()
          }, 25)
        }),
        Math.max(0, deadline - Date.now()),
        `process group ${pid} exit`,
      )
    } finally {
      if (interval !== undefined) clearInterval(interval)
    }
  }
  const cleanup = async () => {
    let cleanupError: Error | undefined
    try {
      await cleanupRunResources()
    } catch (error) {
      cleanupError = asError(error)
    }
    // A failed containment wait must not be followed by deleting a live process's cwd.
    await waitForRecordedRunProcesses(roots, Date.now())
    const removals = await Promise.allSettled(
      roots
        .splice(0)
        .map((root) => rmEfaultTolerant(root, { recursive: true, force: true, maxRetries: 30, retryDelay: 200 })),
    )
    for (const result of removals) {
      if (result.status === "rejected") cleanupError ??= asError(result.reason)
    }
    cleanedRunRoots.clear()
    if (cleanupError !== undefined) throw cleanupError
  }

  return {
    advanceClock: advanceTestClock,
    cleanup,
    cleanupExitResources: exitResources.cleanup,
    cleanupRunResources,
    launchSupervisor,
    makeRun,
    processGroupIsAlive,
    resourceCounts: exitResources.counts,
    trackProcessGroup: (pid: number) => liveProcesses.add(pid),
    untrackProcessGroup: (pid: number) => liveProcesses.delete(pid),
    waitBounded: exitResources.waitBounded,
    waitForExit,
    waitForPath,
  }
}

function asError(error: unknown): Error {
  return error instanceof Error ? error : new Error(String(error))
}
