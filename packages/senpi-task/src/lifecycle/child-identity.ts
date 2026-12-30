import type { TaskRecord } from "../state"
import { readProcessBootId, readProcessStartIdentity } from "../platform/native-process"
import { delay, type LifecycleContext } from "./context"
export type ChildIdentityFields = Pick<TaskRecord, "pid" | "child_start" | "child_boot">
export type ChildStopOutcome = "ended" | "unreadable" | "alive"
/** A start that could not be read at registration; never treated as an old pid-only record. */
const UNREADABLE_CHILD_START = "unreadable"
export function childStartFields(pid: number | undefined): ChildIdentityFields {
  if (pid === undefined) return {}
  const start = readProcessStartIdentity(pid)
  if (start === null) return { pid, child_start: UNREADABLE_CHILD_START }
  const boot = readProcessBootId()
  return { pid, child_start: start, ...(boot === null ? {} : { child_boot: boot }) }
}
export function childState(
  context: Pick<LifecycleContext, "signaller">,
  child: ChildIdentityFields,
): "legacy" | "ours" | "ended" | "unreadable" {
  if (child.child_start === undefined) return "legacy"
  if (child.child_start === UNREADABLE_CHILD_START) {
    return child.pid !== undefined && context.signaller.isAlive(child.pid) ? "unreadable" : "ended"
  }
  if (process.platform === "linux") {
    const boot = readProcessBootId()
    if (boot === null || child.child_boot === undefined) return "unreadable"
    if (child.child_boot !== boot) return "ended"
  }
  if (child.pid === undefined) return "unreadable"
  if (!context.signaller.isAlive(child.pid)) return "ended"
  const actual = readProcessStartIdentity(child.pid)
  if (actual === null) return "unreadable"
  return actual === child.child_start ? "ours" : "ended"
}
export async function stopRecordedChild(
  context: LifecycleContext,
  child: ChildIdentityFields,
  options: {
    readonly wait: () => Promise<void>
    readonly onSignal: (signal: "SIGTERM" | "SIGKILL") => void
    readonly canKill?: () => boolean
  },
): Promise<ChildStopOutcome> {
  const initial = childState(context, child)
  if (initial === "ended" || initial === "unreadable") return initial
  const pid = child.pid
  if (pid === undefined || !context.signaller.isAlive(pid)) return "ended"
  context.signaller.signal(pid, "SIGTERM")
  options.onSignal("SIGTERM")
  await options.wait()
  if (options.canKill !== undefined && !options.canKill()) return "alive"
  const afterWait = childState(context, child)
  if (afterWait === "ended" || afterWait === "unreadable") return afterWait
  if (context.signaller.isAlive(pid)) {
    context.signaller.signal(pid, "SIGKILL")
    options.onSignal("SIGKILL")
  }
  const deadline = Date.now() + Math.max(0, context.orphanKillDelayMs)
  for (;;) {
    if (child.child_start === undefined) {
      if (child.pid === undefined || !context.signaller.isAlive(child.pid)) return "ended"
    } else {
      const state = childState(context, child)
      if (state === "ended" || state === "unreadable") return state
    }
    if (Date.now() >= deadline) return "alive"
    await delay(10)
  }
}
