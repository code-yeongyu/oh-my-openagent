import type { ThreadRestartInput, ThreadToolResult } from "../contracts"
import { failure, targetSession } from "../tools/internals"
import { engineCurrent, engineOutdated } from "../tools/engine-outdated"
import type { ThreadHostView, ThreadToolSurfaceOptions } from "../tools/ports"
import { createThread } from "./create"
import { locateControl } from "./locate"
import { notLiveAnswer } from "./not-live"
import type { ThreadInUse } from "./in-use"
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
 * thread in use (a turn, a compaction, messages queued in its engine, background work) is refused `turn_active`
 * (`reason: "busy"`, `in_use`) unless `interrupt` aborts that work first (`stopIfInUse`); a thread on this device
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
  if (located.kind === "ended") return notLiveAnswer("control", located)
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
  const busy = await stopIfInUse(control, value.interrupt === true)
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

const IN_USE_TEXT: Readonly<Record<ThreadInUse, string>> = {
  turn: "is running a turn",
  compacting: "is compacting its context",
  queued_messages: "has messages queued in its engine",
  background_work: "has background jobs or children still running",
}

/**
 * A thread in use refuses the restart, since unloading it would lose that work, unless the caller asked to abort it
 * first. The abort is `thread_interrupt`'s (turn and background jobs); the engine is then read again, and work that
 * survived it refuses the restart too, so nothing in flight is ever unloaded. Undefined when the thread may restart.
 */
async function stopIfInUse(control: SessionControl, interrupt: boolean): Promise<ThreadToolResult | undefined> {
  const inUse = await control.inUse()
  if (inUse === undefined) return undefined
  const thread = control.thread_id
  if (!interrupt)
    return failure(
      "turn_active",
      `Thread ${thread} ${IN_USE_TEXT[inUse]}, so it was not restarted.`,
      `Restart it once that work ends, or pass interrupt: true to abort it first (tool.thread_restart({ thread: "${thread}", interrupt: true }) in an eval cell).`,
      { ...controlIdentity(control), reason: "busy", in_use: inUse, retry_with: { interrupt: true } },
    )
  const stopped = await control.interrupt()
  const failed = stopped.background.status === "stopped" ? stopped.background.failed : []
  const left = failed.length > 0 ? "background_work" : await control.inUse({ engineOnly: true })
  if (left === undefined) return undefined
  return failure(
    "turn_active",
    `Thread ${thread} was interrupted but still ${IN_USE_TEXT[left]}, so it was not restarted.`,
    `Wait for that work to end (tool.thread_read({ thread: "${thread}" }) shows it), then restart the thread again.`,
    {
      ...controlIdentity(control),
      reason: "abort_incomplete",
      in_use: left,
      ...(failed.length > 0 ? { background_failed: failed } : {}),
    },
  )
}
