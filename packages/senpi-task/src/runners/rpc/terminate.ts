import { type ChildProcess, spawn } from "node:child_process"

import type { TerminateOptions } from "../types"
import { endWindowsDescendant, readProcessStartIdentity, readProcessStartTime } from "../../platform/native-process"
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

const knownRootStarts = new WeakMap<ChildProcess, string>()

export function rememberRpcChildRootStart(child: ChildProcess): void {
  const start = child.pid === undefined ? null : readProcessStartIdentity(child.pid)
  if (start !== null) knownRootStarts.set(child, start)
}

async function terminatePosixProcessGroup(child: ChildProcess, pid: number, delay: number): Promise<void> {
  const rootGone = hasExited(child)
  if (!processGroupExists(pid)) {
    if (!rootGone) await terminateDirectChild(child, delay)
    return
  }
  let captured = knownRootStarts.get(child)
  if (rootGone && captured === undefined) {
    signalProcessGroup(pid, "SIGTERM")
    if (processGroupExists(pid)) signalProcessGroup(pid, "SIGKILL")
    await waitForCondition(() => processGroupExists(pid), PROCESS_EXIT_OBSERVATION_TIMEOUT_MS)
    return
  }
  const actual = readProcessStartIdentity(pid)
  if (captured === undefined) {
    if (actual === null) return terminateDirectChild(child, delay)
    captured = actual
    knownRootStarts.set(child, captured)
  } else if (actual !== null && actual !== captured) return
  const exited = rootGone ? undefined : childExit(child)
  signalProcessGroup(pid, "SIGTERM")
  if (exited === undefined) await waitForCondition(() => processGroupExists(pid), delay)
  else await waitForExitOrDelay(exited, delay)
  const deadline = performance.now() + PROCESS_EXIT_OBSERVATION_TIMEOUT_MS
  if (processGroupExists(pid)) {
    signalProcessGroup(pid, "SIGKILL")
    await waitForCondition(() => processGroupExists(pid), PROCESS_EXIT_OBSERVATION_TIMEOUT_MS)
  }
  // A root the kernel cannot end yet sends no exit event: one window covers the group and the event.
  if (exited !== undefined) await waitForExitOrDelay(exited, remainingObservation(deadline))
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
  spawnTaskkill: (pid: number) => ChildProcess = startTaskkill,
  captureTree: typeof captureParkTree = captureParkTree,
): Promise<void> {
  const pid = child.pid
  if (pid === undefined || hasExited(child)) {
    return
  }
  const deadline = performance.now() + 2 * PROCESS_EXIT_OBSERVATION_TIMEOUT_MS
  const exited = childExit(child)
  let observationMs = PROCESS_EXIT_OBSERVATION_TIMEOUT_MS
  const input = options?.park ? child.stdin : null
  const writable = input?.writable && !input.destroyed && !input.writableEnded
  const tree = writable ? captureTree(pid, readParents) : undefined
  let lookup: ChildProcess | undefined
  try {
    if (writable) {
      // Spend half the existing observation window, not an extra timeout.
      const grace = observationMs / 2
      // A missing snapshot prevents signalling descendants, not closing our own pipe.
      if (finishInput(input)) {
        observationMs -= grace
        await waitForExitOrDelay(exited, grace)
      }
    }
    if (!hasExited(child)) {
      lookup = spawnTaskkill(pid)
      await forceWindowsTree(child, lookup, exited, observationMs, deadline)
    }
  } finally {
    // The root can exit *after* grace but before taskkill finds it. Keep
    // ownership through that race, sharing the original two windows.
    try {
      if (tree && hasExited(child)) await reapParkedDescendants(tree.survivors(), deadline)
    } finally {
      // A detached lookup may still be resolving the PID. Don't block
      // parking on it, but keep the original root handle until it exits.
      if (tree && lookup?.pid !== undefined && !hasExited(lookup)) lookup.once("exit", tree.close)
      else tree?.close()
    }
  }
}

function startTaskkill(pid: number): ChildProcess {
  return spawn("taskkill.exe", ["/PID", String(pid), "/T", "/F"], {
    shell: false,
    stdio: "ignore",
    windowsHide: true,
  })
}

async function forceWindowsTree(
  child: ChildProcess,
  taskkill: ChildProcess,
  exited: Promise<void>,
  observationMs: number,
  deadline: number,
): Promise<void> {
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
  await waitForExitOrDelay(exited, remainingObservation(deadline))
}

function remainingObservation(deadline: number): number {
  return Math.max(0, Math.min(PROCESS_EXIT_OBSERVATION_TIMEOUT_MS, deadline - performance.now()))
}

async function reapParkedDescendants(owned: [number, bigint][], deadline: number): Promise<void> {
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
  await waitForCondition(alive, remainingObservation(deadline))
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
    return !isGroupEnded(error)
  }
}

function signalProcessGroup(pid: number, signal: NodeJS.Signals): void {
  try {
    process.kill(-pid, signal)
  } catch (error) {
    if (!isGroupEnded(error)) {
      throw error
    }
  }
}

// macOS answers EPERM, not success as Linux does, for a group in which only ended processes are left that
// their parent has not collected yet: no member can take a signal any more.
function isGroupEnded(error: unknown): boolean {
  return (
    isNoSuchProcess(error) ||
    (process.platform === "darwin" && error instanceof Error && "code" in error && error.code === "EPERM")
  )
}

function isNoSuchProcess(error: unknown): boolean {
  return error instanceof Error && "code" in error && error.code === "ESRCH"
}

function hasExited(child: ChildProcess): boolean {
  return child.exitCode !== null || child.signalCode !== null
}
