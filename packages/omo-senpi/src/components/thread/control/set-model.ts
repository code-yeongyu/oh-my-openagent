import type { ThreadModel, ThreadToolResult } from "../contracts"
import { createHash } from "node:crypto"
import { exactModel, matchModel, modelPatternFailure } from "../tools/model-match"
import { controlRefusalOf, refuse, type SessionControl, type SessionModelState } from "./port"
import { settleModelSwitch } from "./set-model-outcome"

// thread_set_model's body (#14939) runs only inside a thread call, whose entry loads the thread client sidecar, so it ships
// in that sidecar (live-surface.ts) alone (#15955, LEAD ruling on #14997). Every surface reaches it through the facade
// `setModelOn` in operations.ts.

/** What a model switch carries for the holder's effect ledger: the id itself, or the caller and key it is made from. */
export type SetModelOptions = {
  readonly effectId?: string
  readonly effectKey?: { readonly principal: string; readonly key: string }
}

/**
 * The effect id a model switch carries for an idempotency key (#14939): one per caller and key, within the engine's
 * 256-character bound, so a repeat under the key is answered from the holder's effect ledger and never switches again.
 */
function modelSwitchEffectId(principal: string, key: string): string {
  return `set_model:${createHash("sha256").update(`${principal}\n${key}`).digest("hex").slice(0, 40)}`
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
  { effectId: given, effectKey }: SetModelOptions = {},
): Promise<ThreadToolResult> {
  const effectId =
    given ?? (effectKey === undefined ? undefined : modelSwitchEffectId(effectKey.principal, effectKey.key))
  const options = effectId === undefined ? {} : { effectId }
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
  let previous = await stateBeforeSwitch(control, matched.thinkingLevel)
  let selected: ThreadModel
  try {
    selected = await control.setModel(matched.model.provider, matched.model.id, options)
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
      previous = await stateBeforeSwitch(control, rematched.thinkingLevel)
    } catch (stateError) {
      if (controlRefusalOf(stateError)?.details?.reason === "model_state_unavailable") throw error
      throw stateError
    }
    // The refused first switch is recorded under its effect id with its own model, so the rematch needs an id of its own.
    selected = await control.setModel(
      rematched.model.provider,
      rematched.model.id,
      effectId === undefined ? {} : { effectId: `${effectId}:rematch` },
    )
    matched = rematched
  }
  return await settleModelSwitch(
    control,
    { provider: selected.provider, id: selected.id },
    previous,
    matched.thinkingLevel,
  )
}

/**
 * The holder's state before a switch with a suffix, which a refused level rolls back to and the outcome compares with. A
 * plain switch reads none. A read that fails throws its own failure and a target that reports none is refused, both
 * before any write.
 */
async function stateBeforeSwitch(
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
