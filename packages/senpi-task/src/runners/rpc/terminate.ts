import { type ChildProcess, spawn } from "node:child_process"

import type { TerminateOptions } from "../types"
import { endWindowsDescendant, readProcessStartTime } from "../../platform/native-process"
import { captureParkTree } from "./park-descendants"

const DEFAULT_SIGKILL_DELAY_MS = 5_000
const PROCESS_EXIT_OBSERVATION_TIMEOUT_MS = 2_000
const PROCESS_EXIT_OBSERVATION_INTERVAL_MS = 10

/**
 * THE definition of RPC child termination (single-writer rule): terminate the
 * owned process tree, escalating after the delay on POSIX. This is the ONLY
 * module allowed to send process signals for an RPC child.
 */
export async function terminateRpcChild(child: ChildProcess, options?: TerminateOptions): Promise<void> {
  const pid = child.pid
  if (pid === undefined) {
    return
  }
  if (process.platform === "win32") {
    await terminateWindowsProcessTree(child, options)
    return
  }
  await terminatePosixProcessGroup(child, pid, options?.sigkillDelayMs ?? DEFAULT_SIGKILL_DELAY_MS)
}

async function terminatePosixProcessGroup(child: ChildProcess, pid: number, delay: number): Promise<void> {
  if (!processGroupExists(pid)) {
    await terminateDirectChild(child, delay)
    return
  }
  const exited = childExit(child)
  signalProcessGroup(pid, "SIGTERM")
  await waitForExitOrDelay(exited, delay)
  if (processGroupExists(pid)) {
    signalProcessGroup(pid, "SIGKILL")
    await waitForCondition(() => processGroupExists(pid), PROCESS_EXIT_OBSERVATION_TIMEOUT_MS)
    return
  }
  await exited
}

async function terminateDirectChild(child: ChildProcess, delay: number): Promise<void> {
  if (hasExited(child)) {
    return
  }
  const exited = childExit(child)
  child.kill("SIGTERM")
  await waitForExitOrDelay(exited, delay)
  if (!hasExited(child)) {
    child.kill("SIGKILL")
    await waitForCondition(() => !hasExited(child), PROCESS_EXIT_OBSERVATION_TIMEOUT_MS)
    return
  }
  await exited
}

async function waitForCondition(condition: () => boolean, timeout: number): Promise<void> {
  const deadline = Date.now() + timeout
  while (condition() && Date.now() < deadline) {
    await new Promise<void>((resolve) => setTimeout(resolve, PROCESS_EXIT_OBSERVATION_INTERVAL_MS))
  }
}

async function waitForExitOrDelay(exited: Promise<void>, delay: number): Promise<void> {
  let escalation: ReturnType<typeof setTimeout> | undefined
  await Promise.race([
    exited,
    new Promise<void>((resolve) => {
      escalation = setTimeout(resolve, delay)
      escalation.unref?.()
    }),
  ])
  if (escalation) {
    clearTimeout(escalation)
  }
}

// Unlike SIGTERM on POSIX, taskkill /F can interrupt an owner between a
// transcript append and unlock. An abort ACK only ends the turn. EOF lets
// the stdio RPC host dispose its session before it exits (#16856).
export async function terminateWindowsProcessTree(
  child: ChildProcess,
  options?: TerminateOptions,
  readParents?: () => Map<number, number> | null,
  spawnTaskkill = spawn,
): Promise<void> {
  const pid = child.pid
  if (pid === undefined || hasExited(child)) {
    return
  }
  const exited = childExit(child)
  let observationMs = PROCESS_EXIT_OBSERVATION_TIMEOUT_MS
  const input = options?.park ? child.stdin : null
  if (input?.writable && !input.destroyed && !input.writableEnded) {
    const tree = captureParkTree(pid, readParents)
    try {
      // Spend half the existing observation window, not an extra timeout.
      const grace = observationMs / 2
      // A missing snapshot prevents signalling descendants, not closing our own pipe.
      if (finishInput(input)) {
        observationMs -= grace
        await waitForExitOrDelay(exited, grace)
      }
      if (hasExited(child)) {
        if (tree) await reapParkedDescendants(tree.survivors())
        return
      }
    } finally {
      tree?.close()
    }
  }
  const taskkill = spawnTaskkill("taskkill.exe", ["/PID", String(pid), "/T", "/F"], {
    shell: false,
    stdio: "ignore",
    windowsHide: true,
  })
  // taskkill.exe itself is a process that can hang (AV hooks, a tree member it cannot open): its own
  // completion is not the cleanup contract. The child's exit EVENT is. Race the tool's close against
  // the child's exit and the shared observation window, then reap the tool best-effort (#14300: the
  // open-ended taskkill close held a cleanup hook for 46.8 s, hosted run 44461756495 job 135350180742,
  // after the exit-event wait below was already bounded for run 44169815547).
  let observationWindow: ReturnType<typeof setTimeout> | undefined
  await Promise.race([
    new Promise<void>((resolve, reject) => {
      taskkill.once("error", reject)
      taskkill.once("close", () => resolve())
    }),
    exited,
    new Promise<void>((resolve) => {
      observationWindow = setTimeout(() => resolve(), observationMs)
      observationWindow.unref?.()
    }),
  ]).finally(() => {
    if (observationWindow) clearTimeout(observationWindow)
  })
  // A still-running tree kill is left to finish detached: killing the tool would stop /T /F partway
  // and orphan descendants the child's own exit cannot reach (#14300 review M1).
  if (taskkill.exitCode === null) taskkill.unref()
  if (!hasExited(child)) {
    child.kill("SIGKILL")
  }
  // taskkill /T /F and the SIGKILL fallback both force OS-level termination, but the ChildProcess exit
  // event is a runtime courtesy, not a guarantee: Bun on Windows can leave it undelivered when the
  // stdio pipes outlive the process, and the unbounded wait held a cleanup hook for 46.8 s until its
  // bound (hosted run 44169815547, job 134346049552). The POSIX path already races post-kill liveness
  // against an observation window; Windows now matches: bounded observation, never an open-ended wait.
  await waitForExitOrDelay(exited, PROCESS_EXIT_OBSERVATION_TIMEOUT_MS)
}

async function reapParkedDescendants(owned: [number, bigint][]): Promise<void> {
  for (const [pid, born] of owned) {
    if (process.platform === "win32") endWindowsDescendant(pid, born)
    else if (readProcessStartTime(pid) === born) {
      try {
        process.kill(pid, "SIGKILL")
      } catch (error) {
        if (!isNoSuchProcess(error)) throw error
      }
    }
  }
  if (!owned.length) return
  const alive = () => owned.some(([pid, born]) => readProcessStartTime(pid) === born)
  await waitForCondition(alive, PROCESS_EXIT_OBSERVATION_TIMEOUT_MS)
  if (alive()) throw new Error("An owned RPC descendant survived cooperative exit")
}

function finishInput(input: NonNullable<ChildProcess["stdin"]>): boolean {
  try {
    input.end()
    return true
  } catch {
    // The pipe may have closed between the writable check and end().
    return false
  }
}

function childExit(child: ChildProcess): Promise<void> {
  if (hasExited(child)) {
    return Promise.resolve()
  }
  return new Promise((resolve) => {
    child.once("exit", () => resolve())
  })
}

function processGroupExists(pid: number): boolean {
  try {
    process.kill(-pid, 0)
    return true
  } catch (error) {
    return !isNoSuchProcess(error)
  }
}

function signalProcessGroup(pid: number, signal: NodeJS.Signals): void {
  try {
    process.kill(-pid, signal)
  } catch (error) {
    if (!isNoSuchProcess(error)) {
      throw error
    }
  }
}

function isNoSuchProcess(error: unknown): boolean {
  return error instanceof Error && "code" in error && error.code === "ESRCH"
}

function hasExited(child: ChildProcess): boolean {
  return child.exitCode !== null || child.signalCode !== null
}
