import type { ThreadModel, ThreadSetReasoningInput, ThreadToolResult } from "../contracts"
import type { GatewayStore } from "../gateway/store"
import { refusal } from "../refusal-texts"
import { withdrawQueued } from "../wake/closed-intake"
import { failure, failureResult } from "../tools/internals"
import { exactModel, matchModel, modelPatternFailure } from "../tools/model-match"
import type { ThreadCloseOptions, ThreadUnloadOptions } from "../tools/ports"
import { SESSION_GONE } from "./close-ladder"
import { controlIdentity, controlRefusalOf, refuse, type SessionControl, type SessionModelState } from "./port"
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

/** The unload options a `threads.unload` input names, absent ones left out. */
export function unloadOptions(value: ThreadUnloadOptions): ThreadUnloadOptions {
  return {
    ...(value.interrupt === undefined ? {} : { interrupt: value.interrupt }),
    ...(value.force === undefined ? {} : { force: value.force }),
    ...(value.clear_queue === undefined ? {} : { clear_queue: value.clear_queue }),
    ...(value.children === undefined ? {} : { children: value.children }),
  }
}

/**
 * The SDK's `threads.unload` (omo#14943 T1b): a running turn is refused `turn_active` before anything is sent unless the
 * caller asked to stop it (`interrupt`) or to unload past what holds the session (`force`); `interrupt` sends the turn's
 * abort first, then the unload, which settles what the abort left. The answer names what the unload dropped.
 */
export async function unloadThread(control: SessionControl, options: ThreadUnloadOptions): Promise<ThreadToolResult> {
  const device = control.device === undefined ? {} : { device: control.device }
  try {
    if (options.interrupt !== true && options.force !== true && (await control.running()))
      return failureResult(
        refusal(
          "control.unload_working",
          { thread: control.thread_id, state: "a turn is running" },
          { ...device, command: "unload_session", reason: "turn_active", retry_with: { interrupt: true } },
        ),
      )
    if (options.interrupt === true) await control.interrupt(undefined)
  } catch (error) {
    // A holder that no longer holds the session answers the read or the abort before the unload as it would the unload.
    const reason = controlRefusalOf(error)?.details?.["reason"]
    if (typeof reason !== "string" || !SESSION_GONE.has(reason)) throw error
    return failureResult(
      refusal(
        "control.unload_not_held",
        { thread: control.thread_id, reason },
        { ...device, command: "unload_session", reason },
      ),
    )
  }
  const { outcome, dropped_deliveries, dropped_user_messages } = await control.unload(options)
  return {
    kind: "ok",
    ...controlIdentity(control),
    unloaded: outcome === "unloaded",
    dropped_deliveries: [...dropped_deliveries],
    dropped_user_messages: [...dropped_user_messages],
  }
}

/**
 * One matching rule on the thread's own catalog. A catalog the control holds (bounded in age) decides only an exact
 * provider/id, at once; any other pattern is matched against a fresh catalog. A set the engine refuses (the held
 * catalog may predate the model leaving that device) is answered as a fresh catalog answers it: its own miss, the
 * model it matches set, or the set's refusal when it matches the same model.
 */
export async function setModelOn(
  control: SessionControl,
  model: string,
  provider: string | undefined,
): Promise<ThreadToolResult> {
  const empty = modelPatternFailure(model)
  if (empty !== undefined) return empty
  const fresh = async () => matchModel((await control.getAvailableModels({ fresh: true })).models, model, provider)
  const first = await control.getAvailableModels()
  const held = first.held ? exactModel(first.models, model, provider) : undefined
  let matched: Awaited<ReturnType<typeof fresh>> =
    held !== undefined
      ? { kind: "match" as const, model: held }
      : first.held
        ? await fresh()
        : matchModel(first.models, model, provider)
  if (matched.kind !== "match") return matched
  let previous = await modelBeforeSwitch(control, matched.thinkingLevel)
  let selected: ThreadModel
  try {
    selected = await control.setModel(matched.model.provider, matched.model.id)
  } catch (error) {
    const refusal = controlRefusalOf(error)
    if (refusal === undefined || refusal.code === "idempotency_uncertain") throw error
    let rematched: Awaited<ReturnType<typeof fresh>>
    try {
      rematched = await fresh()
    } catch {
      throw error
    }
    if (rematched.kind !== "match") return rematched
    if (rematched.model.provider === matched.model.provider && rematched.model.id === matched.model.id) throw error
    // The engine's refusal is the more specific answer when the target also cannot report its model state now; any other
    // failure (a transport error reading that state) is its own answer.
    try {
      previous = await modelBeforeSwitch(control, rematched.thinkingLevel)
    } catch (stateError) {
      if (controlRefusalOf(stateError)?.details?.reason === "model_state_unavailable") throw error
      throw stateError
    }
    selected = await control.setModel(rematched.model.provider, rematched.model.id)
    matched = rematched
  }
  if (previous !== undefined && matched.thinkingLevel !== undefined) {
    const refusal = await applyModelThinking(control, selected, previous, matched.thinkingLevel)
    if (refusal !== undefined) return refusal
  }
  return { kind: "ok", ...controlIdentity(control), model: { provider: selected.provider, id: selected.id } }
}

async function modelBeforeSwitch(
  control: SessionControl,
  level: string | undefined,
): Promise<SessionModelState | undefined> {
  if (level === undefined) return undefined
  const previous = await control.getModelState()
  if (previous !== undefined) return previous
  throw refuse(
    "unsupported",
    "The target did not report a current model and thinking level to restore if the suffix fails.",
    "Retry when the target reports its active model and level, or switch the model without a thinking suffix.",
    { reason: "model_state_unavailable" },
  )
}

async function applyModelThinking(
  control: SessionControl,
  selected: ThreadModel,
  previous: SessionModelState,
  level: string,
): Promise<ThreadToolResult | undefined> {
  // A set_model receipt can acknowledge a switch held for compaction. Never apply the level to the old model.
  try {
    const active = await control.getModelState()
    if (active === undefined || !sameModel(active.model, selected))
      return partialModelSwitch(control, selected, previous, level, "model_switch_unconfirmed")
  } catch (error) {
    return partialModelSwitch(control, selected, previous, level, "model_switch_unconfirmed", error)
  }
  let refusal: ThreadToolResult | undefined
  try {
    refusal = await applyThinkingLevel(control, level)
  } catch (error) {
    const partial = await restoreModelState(control, selected, previous, level)
    if (partial !== undefined) return partial
    throw error
  }
  if (refusal !== undefined) return (await restoreModelState(control, selected, previous, level)) ?? refusal
}

function sameModel(left: ThreadModel, right: ThreadModel): boolean {
  return left.provider === right.provider && left.id === right.id
}

function partialModelSwitch(
  control: SessionControl,
  selected: ThreadModel,
  previous: SessionModelState,
  level: string,
  reason: "model_switch_unconfirmed" | "model_restore_failed",
  error?: unknown,
): ThreadToolResult {
  return failure(
    "partial_commit",
    "The model and thinking change did not complete and the prior state could not be confirmed.",
    "Read the target's current model and thinking level before retrying.",
    {
      ...controlIdentity(control),
      reason,
      previous_model: previous.model,
      previous_thinking_level: previous.thinkingLevel,
      selected_model: selected,
      requested_thinking_level: level,
      ...(error === undefined
        ? {}
        : { detail: controlRefusalOf(error)?.code ?? (error instanceof Error ? error.message : String(error)) }),
    },
  )
}

async function restoreModelState(
  control: SessionControl,
  selected: ThreadModel,
  previous: SessionModelState,
  level: string,
): Promise<ThreadToolResult | undefined> {
  const partial = (error: unknown) =>
    partialModelSwitch(control, selected, previous, level, "model_restore_failed", error)
  try {
    let current = await control.getModelState()
    if (current === undefined) return partial("model_state_unavailable")
    if (!sameModel(current.model, previous.model)) {
      if (!sameModel(current.model, selected)) return partial("active_model_changed")
      await control.setModel(previous.model.provider, previous.model.id)
      current = await control.getModelState()
      if (current === undefined || !sameModel(current.model, previous.model)) return partial("restore_unconfirmed")
    }
    if (current.thinkingLevel !== previous.thinkingLevel) {
      await control.setThinkingLevel(previous.thinkingLevel)
      const restored = await control.getModelState()
      if (
        restored === undefined ||
        !sameModel(restored.model, previous.model) ||
        restored.thinkingLevel !== previous.thinkingLevel
      )
        return partial("restore_unconfirmed")
    }
  } catch (error) {
    return partial(error)
  }
}

export async function setThinkingLevelOn(
  control: SessionControl,
  level: ThreadSetReasoningInput["level"],
  scope: ThreadSetReasoningInput["scope"],
): Promise<ThreadToolResult> {
  const refusal = await applyThinkingLevel(control, level)
  return refusal ?? { kind: "ok", ...controlIdentity(control), level, scope: scope ?? "session" }
}

async function applyThinkingLevel(control: SessionControl, level: string): Promise<ThreadToolResult | undefined> {
  try {
    await control.setThinkingLevel(level)
  } catch (error) {
    if (controlRefusalOf(error)?.code !== "thinking_level_unsupported") throw error
    const supported = await control.getAvailableThinkingLevels()
    return failureResult(refusal("control.thinking_level_unsupported", { level }, { supported }))
  }
}
