import type { ThreadModel, ThreadModelInEffect, ThreadToolResult } from "../contracts"
import { threadToolFailure } from "../errors"
import { failure } from "../tools/internals"
import { applyThinkingLevel } from "./operations"
import { controlIdentity, controlRefusalOf, type SessionControl, type SessionModelState } from "./port"

/**
 * #14939: a `set_model` reply acknowledges a switch the holder keeps until its next compaction exactly as one it applied,
 * so only the holder's state read after the reply tells them apart. The level goes onto the selected model only once that
 * model is in effect (never onto the old one); a refused or failed level rolls the switch back. The outcome is then
 * classified from the state read after all of that settled (`classifySwitch`), never from what was attempted.
 */
export async function settleModelSwitch(
  control: SessionControl,
  selected: ThreadModel,
  previous: SessionModelState | undefined,
  level: string | undefined,
): Promise<ThreadToolResult> {
  const after = await stateAfterSwitch(control)
  if (!("model" in after)) return switchUncertain(control, selected, level, after.unread)
  if (level === undefined || previous === undefined || !sameModel(after.model, selected))
    return classifySwitch(control, { selected, level, previous, final: after })
  const attempt = await applyLevelOrRollBack(control, selected, previous, level)
  const final = await stateAfterSwitch(control)
  if (!("model" in final)) return switchUncertain(control, selected, level, final.unread)
  return classifySwitch(control, { selected, level, previous, final, ...attempt })
}

/** What the level step left: the holder's typed refusal of the level, or the failure that started the rollback. */
type LevelAttempt = { readonly refusal?: ThreadToolResult; readonly cause?: unknown; readonly rolledBack?: boolean }

/**
 * The level onto the selected model, now in effect. A refused or failed level rolls the switch back toward `previous`:
 * the model, unless something other than this call changed it meanwhile, then the level. A rollback step that fails is
 * not answered here: the state read after it decides the outcome, and its cause travels in `details.detail`.
 */
async function applyLevelOrRollBack(
  control: SessionControl,
  selected: ThreadModel,
  previous: SessionModelState,
  level: string,
): Promise<LevelAttempt> {
  let refusal: ThreadToolResult | undefined
  try {
    refusal = await applyThinkingLevel(control, level)
  } catch (error) {
    return { cause: error, rolledBack: true, ...(await rollBack(control, selected, previous)) }
  }
  if (refusal === undefined) return {}
  return { refusal, rolledBack: true, ...(await rollBack(control, selected, previous)) }
}

async function rollBack(
  control: SessionControl,
  selected: ThreadModel,
  previous: SessionModelState,
): Promise<{ readonly rollbackCause?: unknown }> {
  try {
    const current = await control.getModelState()
    if (current === undefined) return { rollbackCause: "model_state_unavailable" }
    if (!sameModel(current.model, previous.model)) {
      if (!sameModel(current.model, selected)) return { rollbackCause: "active_model_changed" }
      await control.setModel(previous.model.provider, previous.model.id)
    }
    // The level is written back only onto the previous model, confirmed in effect: never onto the selected one.
    const restored = await control.getModelState()
    if (restored === undefined) return { rollbackCause: "model_state_unavailable" }
    if (!sameModel(restored.model, previous.model)) return { rollbackCause: "restore_unconfirmed" }
    if (restored.thinkingLevel !== previous.thinkingLevel) await control.setThinkingLevel(previous.thinkingLevel)
    return {}
  } catch (error) {
    return { rollbackCause: error }
  }
}

type SwitchPart = "model" | "thinking_level"

/**
 * #14939 review: the outcome of a switch, from the state observed after it settled. Each asked part (the model; the level
 * with a suffix) is compared with its value before the call and the value asked for: every asked part at its asked value
 * is `applied`; the asked model held for compaction is `after_compaction`; a part this call changed at its asked value
 * while another asked part is not is `partial_commit`, `applied` listing only the changed parts observed at the asked
 * value and `not_applied` every asked part that is not (one asked at the value it already had and moved away by someone
 * else included); no changed part at the asked value is `not_applied`, `unchanged` when every part still has its value
 * from before the call and no other switch is held, `changed_elsewhere` otherwise.
 */
function classifySwitch(
  control: SessionControl,
  facts: {
    readonly selected: ThreadModel
    readonly level: string | undefined
    readonly previous: SessionModelState | undefined
    readonly final: SessionModelState
  } & LevelAttempt & { readonly rollbackCause?: unknown },
): ThreadToolResult {
  const { selected, level, previous, final } = facts
  const parts: readonly {
    readonly part: SwitchPart
    readonly asked: boolean
    readonly before: boolean | undefined
    readonly changing: boolean
  }[] = [
    {
      part: "model",
      asked: sameModel(final.model, selected),
      before: previous === undefined ? undefined : sameModel(final.model, previous.model),
      changing: previous === undefined || !sameModel(selected, previous.model),
    },
    ...(level === undefined
      ? []
      : [
          {
            part: "thinking_level" as const,
            asked: final.thinkingLevel === level,
            before: previous === undefined ? undefined : final.thinkingLevel === previous.thinkingLevel,
            changing: previous === undefined || level !== previous.thinkingLevel,
          },
        ]),
  ]
  // Success needs every asked part observed at its asked value, the ones it already had included: a part someone else
  // moved meanwhile makes the request not fully in effect.
  if (parts.every((part) => part.asked)) return switchApplied(control, selected, final)
  const applied = parts.filter((part) => part.changing && part.asked)
  const notInEffect = parts.filter((part) => !part.asked)
  const heldSelected = final.pendingModel !== undefined && sameModel(final.pendingModel, selected)
  if (heldSelected && !parts[0]?.asked && parts.every((part) => part.before !== false))
    return {
      kind: "ok",
      ...controlIdentity(control),
      model: selected,
      model_switch: "after_compaction",
      in_effect: inEffect(final),
      pending: {
        model: selected,
        ...(level === undefined ? {} : { thinking_level: level, thinking_level_sent: false }),
      },
    }
  const cause = facts.cause ?? facts.rollbackCause
  // A plain switch reads no state before it (a relay round trip it cannot afford): the confirmation read proves the
  // request is not in effect, not whether anything else moved.
  if (previous === undefined)
    return switchNotApplied(control, { selected, level, final, reason: "not_compared", cause })
  if (applied.length > 0)
    return partialModelSwitch(control, {
      selected,
      previous,
      level,
      final,
      applied: applied.map((part) => part.part),
      notApplied: notInEffect.map((part) => part.part),
      reason:
        facts.rolledBack === true
          ? "rollback_incomplete"
          : notInEffect.some((part) => !part.changing)
            ? "changed_elsewhere"
            : "thinking_level_unconfirmed",
      cause,
    })
  const unchanged = parts.every((part) => part.before === true) && final.pendingModel === undefined
  // The holder's typed refusal of the level, its rollback complete, stays that refusal: nothing changed and it says why.
  if (unchanged && facts.refusal !== undefined && facts.refusal.kind === "error")
    return {
      kind: "error",
      error: { ...facts.refusal.error, details: { ...facts.refusal.error.details, in_effect: inEffect(final) } },
    }
  return switchNotApplied(control, {
    selected,
    level,
    final,
    reason: unchanged ? "unchanged" : "changed_elsewhere",
    cause,
  })
}

async function stateAfterSwitch(control: SessionControl): Promise<SessionModelState | { readonly unread: unknown }> {
  try {
    return (await control.getModelState()) ?? { unread: "model_state_unavailable" }
  } catch (error) {
    return { unread: error }
  }
}

function inEffect(state: SessionModelState): ThreadModelInEffect {
  return { model: state.model, thinking_level: state.thinkingLevel }
}

function switchApplied(control: SessionControl, selected: ThreadModel, state: SessionModelState): ThreadToolResult {
  return {
    kind: "ok",
    ...controlIdentity(control),
    model: selected,
    model_switch: "applied",
    in_effect: inEffect(state),
  }
}

function failureDetail(error: unknown): string {
  return controlRefusalOf(error)?.code ?? (error instanceof Error ? error.message : String(error))
}

/** The holder's state could not be read after `set_model`: the switch may or may not have happened. */
function switchUncertain(
  control: SessionControl,
  selected: ThreadModel,
  level: string | undefined,
  cause: unknown,
): ThreadToolResult {
  return {
    kind: "error",
    error: {
      ...threadToolFailure(
        "idempotency_uncertain",
        "The model switch was sent, but the target's model state could not be read back, so whether it took effect is unknown.",
        "Read the target's current model and thinking level before repeating; repeating the same switch is safe.",
        {
          ...controlIdentity(control),
          reason: "model_switch_unconfirmed",
          selected_model: selected,
          ...(level === undefined ? {} : { requested_thinking_level: level }),
          detail: failureDetail(cause),
        },
      ),
      uncertain: true,
    },
  }
}

const NOT_APPLIED_MESSAGES = {
  unchanged: "its state is the one it had before the call",
  changed_elsewhere: "its state changed in a way this call did not ask for",
  not_compared: "no switch to it is held",
} as const

/**
 * The holder answered the switch and its state shows none of the asked parts in effect and no switch to the asked model
 * held. Where the state before the call was read (a suffix): `unchanged` when it is that state, `changed_elsewhere` when
 * something else moved it; a plain switch reads none, so it is `not_compared` and claims nothing about the rest.
 */
function switchNotApplied(
  control: SessionControl,
  facts: {
    readonly selected: ThreadModel
    readonly level: string | undefined
    readonly final: SessionModelState
    readonly reason: keyof typeof NOT_APPLIED_MESSAGES
    readonly cause?: unknown
  },
): ThreadToolResult {
  const { selected, level, final, reason, cause } = facts
  return failure(
    "not_applied",
    `The switch to ${selected.provider}/${selected.id} is not in effect: ${NOT_APPLIED_MESSAGES[reason]}.`,
    "The request is not in effect; it is safe to repeat the call, or pick another model.",
    {
      ...controlIdentity(control),
      reason,
      selected_model: selected,
      ...(level === undefined ? {} : { requested_thinking_level: level }),
      in_effect: inEffect(final),
      ...(final.pendingModel === undefined ? {} : { pending: { model: final.pendingModel } }),
      ...(cause === undefined ? {} : { detail: failureDetail(cause) }),
    },
  )
}

function sameModel(left: ThreadModel, right: ThreadModel): boolean {
  return left.provider === right.provider && left.id === right.id
}

/**
 * Some asked parts are in effect and some are not, as observed after the switch (and any rollback) settled:
 * `details.partial` lists only the parts observed at the asked value, and `in_effect` the observed state.
 */
function partialModelSwitch(
  control: SessionControl,
  facts: {
    readonly selected: ThreadModel
    readonly previous: SessionModelState
    readonly level: string | undefined
    readonly final: SessionModelState
    readonly applied: readonly SwitchPart[]
    readonly notApplied: readonly SwitchPart[]
    readonly reason: "rollback_incomplete" | "changed_elsewhere" | "thinking_level_unconfirmed"
    readonly cause?: unknown
  },
): ThreadToolResult {
  const { selected, previous, level, final, applied, notApplied, reason, cause } = facts
  return failure(
    "partial_commit",
    `The switch did not complete: ${applied.join(" and ")} took effect, ${notApplied.join(" and ")} did not.`,
    "Read details.partial for what is in effect, then set what did not take effect again: the model with thread_set_model, the level with thread_set_reasoning (tool.thread_set_model() and tool.thread_set_reasoning() in an eval cell).",
    {
      ...controlIdentity(control),
      reason,
      partial: { applied, not_applied: notApplied, in_effect: inEffect(final) },
      previous_model: previous.model,
      previous_thinking_level: previous.thinkingLevel,
      selected_model: selected,
      ...(level === undefined ? {} : { requested_thinking_level: level }),
      ...(cause === undefined ? {} : { detail: failureDetail(cause) }),
    },
  )
}
