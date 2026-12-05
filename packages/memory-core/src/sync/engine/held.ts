// Items sync holds out of the push (#12284), and the renders it owes because of them. An edit larger
// than one batch may carry is never journaled, sliced or truncated (local-capture.ts); an op an older
// build already queued at that size is wound back into its file first, and only ops this device
// cannot wind back stay pending, as `stuck`. Each cycle records the keys it held, which status()
// names until none is left. A peer's edit to a held key reaches the doc but not the file; the key is
// owed a render, which the first cycle after the hold ends performs (apply.ts).

import { createHash } from "node:crypto"

import { type BatchBudget, planBatches } from "./batches"
import type { EngineDeps } from "./engine-deps"
import type { HeldShown } from "./engine-types"
import { describeOversizedItems } from "./failure"
import type { EngineState, HeldItems, OwedRender, SyncJournal } from "./journal"
import type { CaptureHolds } from "./local-capture"

/** The batch budget the sealer states: its receivers' bound (or the deps' override) and its record cost (#13676). */
export const batchBudget = (deps: EngineDeps): BatchBudget => ({
  limit: deps.batchBytes ?? deps.sealer.limitBytes,
  cost: (item) => deps.sealer.recordBytes(item.key, item.bytes),
})

/** The held items as a UI shows them, with the cycle the hold began and how many cycles it has lasted. */
export const heldShown = (held: HeldItems, limitBytes: number): HeldShown => ({
  failure: describeOversizedItems(held.keys, limitBytes, held.stuck ?? []),
  since: held.since,
  attempts: held.cycles,
})

/** What a held decision depends on: the working text and the item doc's version. */
export const heldPrint = (text: string | null, version: string): string =>
  `${createHash("sha256")
    .update(text === null ? "\u0000absent" : `t:${text}`)
    .digest("hex")}@${version}`

/** Whether two holds name the same items the same way: the cycle count alone is no change (#12393). */
const sameHold = (a: HeldItems | null, b: HeldItems | null): boolean =>
  a === null || b === null
    ? a === b
    : JSON.stringify([a.keys, a.stuck ?? [], Object.entries(a.prints ?? {}).sort()]) ===
      JSON.stringify([b.keys, b.stuck ?? [], Object.entries(b.prints ?? {}).sort()])

/** How a cycle ends: what it captured, what it writes to the state anyway, and whether it already wrote the state. */
export interface CycleEnd {
  readonly holds: Pick<CaptureHolds, "held" | "withheld">
  /** The state the cycle writes at its end (its sync time, when it saw no refusal); the hold rides on that write. */
  readonly settled: Partial<EngineState>
  /** The cycle already wrote the state elsewhere (a refusal while paused): a hold then counts this cycle too. */
  readonly wroteState: boolean
}

/**
 * Records this cycle's held keys with the cycle's `settled` state and returns them: the captured ones by
 * fingerprint, plus the stuck ones (pending ops no batch can carry and this device could not wind back, and the
 * `withheld` keys it must not send). Only a cycle that writes nothing else and leaves the hold unchanged (no hold
 * before or after included) skips the write, so a stable hold on an idle device costs no state write (#12393).
 */
export async function recordHeld(
  deps: EngineDeps,
  journal: SyncJournal,
  { holds, settled, wroteState }: CycleEnd,
): Promise<readonly string[]> {
  const { held: captured, withheld } = holds
  const stuck = [
    ...new Set([
      ...planBatches((await journal.pending()).items, batchBudget(deps), withheld).held.map((item) => item.key),
      ...withheld,
    ]),
  ].sort()
  const keys = [...new Set([...captured.keys(), ...stuck])].sort()
  const previous = (await journal.state()).held
  const held =
    keys.length === 0
      ? null
      : {
          keys,
          stuck,
          since: previous?.since ?? deps.clock.now(),
          cycles: (previous?.cycles ?? 0) + 1,
          prints: Object.fromEntries(captured),
        }
  if (Object.keys(settled).length > 0 || (wroteState && held !== null) || !sameHold(previous, held))
    await journal.updateState({ ...settled, held })
  return keys
}

/** `owed` with `key` owed a render by `principals` (merged into an existing entry). */
export function oweRender(owed: readonly OwedRender[], key: string, principals: readonly string[]): OwedRender[] {
  const prior = owed.find((o) => o.key === key)
  const merged = [...new Set([...(prior?.principals ?? []), ...principals])].sort()
  return [...owed.filter((o) => o.key !== key), { key, principals: merged }].sort((a, b) => a.key.localeCompare(b.key))
}

/** `owed` without the keys a cycle rendered (or could never render here). */
export const dischargeOwed = (owed: readonly OwedRender[], keys: readonly string[]): OwedRender[] =>
  owed.filter((o) => !keys.includes(o.key))
