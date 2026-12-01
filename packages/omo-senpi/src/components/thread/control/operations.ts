import type { ThreadSetReasoningInput, ThreadToolResult } from "../contracts"
import type { GatewayStore } from "../gateway/store"
import { loadedThreadClient, loadThreadClient, refusal } from "../refusal-texts"
import { withdrawQueued } from "../wake/closed-intake"
import { failure, failureResult } from "../tools/internals"
import type { ThreadCloseOptions } from "../tools/ports"
import { controlIdentity, controlRefusalOf, type SessionControl } from "./port"
import type { SetModelOptions } from "./set-model"
import type { setThreadReasoning as reasoningBody, unloadThread as unloadBody } from "./located-bodies"
import type { archiveThread as archiveBody } from "../tools/archive-ops"
import { unacted } from "./unacted"

/** A control's answer for a thread no engine holds live, on this device or another: nothing acted, so a key retries it. */
export const NOT_LIVE: ThreadToolResult = unacted(
  failure("not_resumable", "The thread has no live owner.", "Retry when the target is live."),
)

/** Runs one control body and answers its typed refusal as data; every other throw stays the leg's transport failure. */
export async function answered(body: () => Promise<ThreadToolResult>): Promise<ThreadToolResult> {
  try {
    return await body()
  } catch (error) {
    const refusal = controlRefusalOf(error)
    if (refusal === undefined) throw error
    return { kind: "error", error: refusal }
  }
}

/**
 * The one body of each control tool, over the control `locateControl` found: the thread tools and the `omo remote`
 * verbs run exactly these. A control's typed refusal propagates as thrown; the caller answers it as data.
 */

export async function interruptThread(control: SessionControl, turnId: string | undefined): Promise<ThreadToolResult> {
  const result = await control.interrupt(turnId)
  return {
    kind: "ok",
    ...controlIdentity(control),
    ...(result.turn_id === undefined ? {} : { turn_id: result.turn_id }),
    interrupted: result.interrupted,
    background: result.background,
  }
}

/** The close options a `thread_close` input names, absent ones left out. */
export function closeOptions(value: {
  readonly force?: boolean | undefined
  readonly graceful?: boolean | undefined
  readonly wait_ms?: number | undefined
}): ThreadCloseOptions {
  return {
    ...(value.force === undefined ? {} : { force: value.force }),
    ...(value.graceful === undefined ? {} : { graceful: value.graceful }),
    ...(value.wait_ms === undefined ? {} : { wait_ms: value.wait_ms }),
  }
}

function closeOptionsFailure(options: ThreadCloseOptions): ThreadToolResult | undefined {
  if (options.graceful === true && options.force === true)
    return failure(
      "invalid_arguments",
      "graceful and force exclude each other: a graceful close lets the turn end, a forced one stops it.",
      "Pass one of them.",
    )
  if (options.wait_ms !== undefined && options.graceful !== true)
    return failure(
      "invalid_arguments",
      "wait_ms only bounds a graceful close: a close without graceful does not wait for the turn.",
      "Pass graceful: true with wait_ms, or drop wait_ms.",
    )
  return undefined
}

/**
 * What this device's gateway holds for a thread nothing live holds, answered before its close (#14648). The thread stays
 * resumable from its session file until the close retires it; what can still be pending for it is the messages this
 * device's gateway stored for a wake that never ran it. As a live close never drops an unread message unless asked
 * (omo#14234), a plain close names them and is refused; `force` or `graceful` takes them out of the gateway, so no later
 * wake opens the thread for them, and the answer lists them. A thread on another device holds its messages in that
 * device's gateway: nothing to drop here. Returns the refusal, or the ids it dropped.
 */
export async function dropHeldOnClose(
  store: GatewayStore,
  located: { readonly thread_id: string; readonly device?: string },
  options: ThreadCloseOptions = {},
): Promise<ThreadToolResult | readonly string[]> {
  const invalid = closeOptionsFailure(options)
  if (invalid !== undefined) return invalid
  if (located.device !== undefined) return []
  const held = (await store.list({ target_durable_id: located.thread_id })).filter((row) => row.state === "queued")
  if (held.length === 0) return []
  if (options.force !== true && options.graceful !== true)
    return failure(
      "turn_active",
      `Thread ${located.thread_id} is not running, but this device holds ${held.length} message(s) for it that it has not read (${held.map((row) => row.delivery_id).join(", ")}); they wait for it to wake, and closing it would drop them.`,
      "Close it with force: true to drop them (the result lists dropped_deliveries), or open it with thread_create (tool.thread_create({ thread }) in an eval cell) so it reads them.",
      { pending_deliveries: held.map((row) => row.delivery_id), retry_with: { force: true } },
    )
  return await withdrawQueued(store, located.thread_id)
}

export async function closeThread(
  control: SessionControl,
  options: ThreadCloseOptions = {},
): Promise<ThreadToolResult> {
  const invalid = closeOptionsFailure(options)
  if (invalid !== undefined) return invalid
  const { outcome, dropped_deliveries, graceful } = await control.close(options)
  if (outcome === "held_elsewhere")
    return failureResult(
      refusal(
        "control.close_held_elsewhere",
        { thread: control.thread_id },
        control.device === undefined ? undefined : { device: control.device },
      ),
    )
  const closed = outcome === "closed"
  return {
    kind: "ok",
    ...controlIdentity(control),
    closed,
    reason: closed ? "closed" : "not_live",
    dropped_deliveries: [...dropped_deliveries],
    ...(graceful === undefined ? {} : { graceful }),
  }
}

/**
 * `thread_close` of a located thread (the tools and the SDK): a close retires the thread (`retired.ts`), live or not, so
 * no later delivery, wake or reopen for a read or a send resumes it (2026-11-27). A thread nothing runs is retired
 * without a record to the engine (`retired`); one already retired answers `already_retired`. `sessions` absent (a
 * surface with no session directory) closes as before, retiring nothing.
 */
/**
 * `thread_set_model`'s body, matching the model on the thread's own catalog and classifying the switch from the holder's
 * state after it (set-model.ts). It ships only in the thread client sidecar, which every call's entry loads, so this hands
 * the call to the loaded sidecar.
 */
export async function setModelOn(
  control: SessionControl,
  model: string,
  provider: string | undefined,
  options: SetModelOptions = {},
): Promise<ThreadToolResult> {
  const client = loadedThreadClient() ?? (await loadThreadClient())
  return await client.setModelOn(control, model, provider, options)
}

/**
 * thread_set_reasoning's, thread_archive's and threads.unload's bodies (control/located-bodies.ts, tools/archive-ops.ts):
 * they run only inside a thread call, so they ship in the thread client sidecar, which every call's entry loads (#14951).
 */
export const setThreadReasoning: typeof reasoningBody = async (...args) =>
  (loadedThreadClient() ?? (await loadThreadClient())).setThreadReasoning(...args)
export const unloadThread: typeof unloadBody = async (...args) =>
  (loadedThreadClient() ?? (await loadThreadClient())).unloadThread(...args)
export const archiveThread: typeof archiveBody = async (...args) =>
  (loadedThreadClient() ?? (await loadThreadClient())).archiveThread(...args)

export async function setThinkingLevelOn(
  control: SessionControl,
  level: ThreadSetReasoningInput["level"],
  scope: ThreadSetReasoningInput["scope"],
): Promise<ThreadToolResult> {
  const refusal = await applyThinkingLevel(control, level)
  return refusal ?? { kind: "ok", ...controlIdentity(control), level, scope: scope ?? "session" }
}

export async function applyThinkingLevel(
  control: SessionControl,
  level: string,
): Promise<ThreadToolResult | undefined> {
  try {
    await control.setThinkingLevel(level)
  } catch (error) {
    if (controlRefusalOf(error)?.code !== "thinking_level_unsupported") throw error
    const supported = await control.getAvailableThinkingLevels()
    return failureResult(refusal("control.thinking_level_unsupported", { level }, { supported }))
  }
}
