import type { ThreadRestartInput, ThreadToolResult } from "../contracts"
import { failure, targetSession } from "../tools/internals"
import { engineCurrent, engineOutdated } from "../tools/engine-outdated"
import type { ThreadHostView, ThreadToolSurfaceOptions } from "../tools/ports"
import { createThread } from "./create"
import { locateControl } from "./locate"
import { notLiveAnswer } from "./not-live"
import { controlIdentity, type SessionControl } from "./port"

/** What a restart needs from the surface that runs it (the agent tools or the thread SDK). */
export type RestartContext = {
  readonly callerId: string
  /** The call's operation id; the reopen runs under its own id derived from it. */
  readonly operationId: string
  /** A fresh host view: the restart reads the device again after the close and after the reopen. */
  readonly view: () => Promise<ThreadHostView>
}

const unreachablePrompt = (): never => {
  throw new Error("a restart reopens a thread without a prompt")
}

/** The engine version the holder of `thread` reports now: this device's listing, or the other device's account row. */
async function engineNow(
  options: ThreadToolSurfaceOptions,
  context: RestartContext,
  thread: string,
  device: string | undefined,
): Promise<string | undefined> {
  const current = await context.view()
  if (device === undefined) return targetSession(current, thread)?.engine_version
  const located = await locateControl(options, current, thread, true, context.callerId)
  return located.kind === "control" ? located.row?.engine_version : undefined
}

/**
 * #15901 `thread_restart`: moves a live thread onto the newest engine installed on the device that holds it, keeping
 * its id and transcript. A terminal owns its process (omo#14313), so a terminal-held thread is refused naming it; a
 * running turn is refused `turn_active` (`reason: "busy"`) unless `interrupt` stops it first; a thread on this device
 * already on the installed engine answers `restarted: false`. The restart unloads the session without recording a
 * close on request and without retiring it (`record: false`, never `thread_close`'s retirement), so the messages this
 * device's gateway holds for it stay queued and the reopened session drains them once, as any start-up does (#16079).
 * The reopen is `thread_create`'s, on the operator host the installed build ensures (#15716, #16401); the answer reads
 * the engine back, and a reopen that came back on the old engine (its host could not be handed over) is `not_applied`.
 */
export async function restartThread(
  options: ThreadToolSurfaceOptions,
  current: ThreadHostView,
  value: ThreadRestartInput,
  context: RestartContext,
): Promise<ThreadToolResult> {
  const located = await locateControl(options, current, value.thread, value.all_scope, context.callerId)
  if (located.kind === "error") return located.result
  if (located.kind === "not_live") return notLiveAnswer("control", located)
  const { control } = located
  const thread = control.thread_id
  const session = control.device === undefined ? targetSession(current, thread) : undefined
  if (session?.endpoint_kind === "tui")
    return failure(
      "unsupported",
      `Thread ${thread} runs in an interactive terminal, which owns its process; a restart cannot move it.`,
      `Quit omo in the terminal running "${control.title}" and start it again there; the thread resumes on the installed engine.`,
      { thread, reason: "terminal_held", terminal: control.title },
    )
  const before = session?.engine_version ?? located.row?.engine_version
  // Only this device knows what it has installed; another device's thread is restarted without that comparison.
  const installed = control.device === undefined ? await options.installedEngineVersion?.() : undefined
  if (before !== undefined && installed !== undefined && engineCurrent(before, installed))
    return {
      kind: "ok",
      ...controlIdentity(control),
      restarted: false,
      reason: "already_current",
      engine_version: before,
      installed_version: installed,
    } as ThreadToolResult
  const busy = await stopIfRunning(control, value.interrupt === true)
  if (busy !== undefined) return busy
  const closed = await control.close({ record: false })
  if (closed.outcome === "held_elsewhere")
    return failure(
      "foreign_live_owner",
      `Another client still holds thread ${thread}, so its process kept running and nothing was restarted.`,
      "Detach that client (or close the thread there), then restart it again.",
      { thread },
    )
  const reopened = await createThread(
    options,
    await context.view(),
    { thread, ...(control.device === undefined ? {} : { all_scope: true }) },
    {
      operationId: `${context.operationId}:restart-reopen`,
      callerId: context.callerId,
      view: context.view,
      deliverPrompt: unreachablePrompt,
      awaitPromptStart: unreachablePrompt,
    },
  )
  if (reopened.kind === "error")
    return failure(
      reopened.error.code,
      `Thread ${thread} was unloaded for the restart, but reopening it failed: ${reopened.error.message}`,
      `Reopen it with tool.thread_create({ thread: "${thread}" }) in an eval cell; the messages held for it are kept and it reads them when it starts.`,
      { ...reopened.error.details, thread, unloaded: true, reopened: false },
    )
  const after = await engineNow(options, context, thread, control.device)
  const answer = {
    kind: "ok" as const,
    ...controlIdentity(control),
    restarted: true,
    ...(before === undefined ? {} : { previous_engine_version: before }),
    ...(after === undefined ? {} : { engine_version: after }),
    ...(installed === undefined ? {} : { installed_version: installed }),
  }
  if (after !== undefined && installed !== undefined && engineOutdated(thread, after, installed) !== undefined)
    return failure(
      "not_applied",
      `Thread ${thread} was reopened, but its host still runs engine ${after}, older than the ${installed} installed here.`,
      "Hand the host over to the installed build with `omo host handoff` once its other threads are idle, then restart the thread again.",
      { ...answer, reason: "host_not_handed_over" },
    )
  return answer as ThreadToolResult
}

/** A running turn refuses the restart, unless the caller asked to interrupt it first; undefined when nothing runs now. */
async function stopIfRunning(control: SessionControl, interrupt: boolean): Promise<ThreadToolResult | undefined> {
  if (!(await control.running())) return undefined
  if (!interrupt)
    return failure(
      "turn_active",
      `Thread ${control.thread_id} is running a turn, so it was not restarted.`,
      `Restart it once the turn ends, or pass interrupt: true to stop the turn first (tool.thread_restart({ thread: "${control.thread_id}", interrupt: true }) in an eval cell).`,
      { ...controlIdentity(control), reason: "busy", retry_with: { interrupt: true } },
    )
  await control.interrupt()
  return undefined
}
