import type { OmoFailure, OmoPrincipal, RootCallKey } from "../contract"
import { ROOT_CALL_ANSWERS } from "../contract/call-answers"
import { OMO_CODE_REGISTRY, type OmoCode } from "../contract/codes"
import { PRINCIPAL_MATRIX } from "../contract/principal-matrix"
import type { CallGate } from "./agent-gate"
import { HELD_ALLOWS } from "./held-allows"
import { PENDING_CELLS } from "./pending-cells"

/** The facts of a root a matrix line may be conditioned on: the root options it was built with. */
export type RootFacts = Readonly<Record<string, unknown>>

const registered = (code: string): code is Exclude<OmoCode, "not_implemented"> => Object.hasOwn(OMO_CODE_REGISTRY, code)

// A line applies at the boundary when it names no call input, and its root condition, if any, is an option this root
// was built with. The input-dependent lines (self, author, the send legs, a wider permission preset) are answered by
// the core that reads the input, before its own side effect.
function boundaryLines(facts: RootFacts) {
  return PRINCIPAL_MATRIX.filter(
    (line) => line.input === undefined && Object.keys(line.root ?? {}).every((option) => facts[option] !== undefined),
  )
}

/** The calls no line of the matrix names: a pair with no cell is refused by default, never served by omission. */
export const UNLINED_CALLS: readonly RootCallKey[] = (Object.keys(ROOT_CALL_ANSWERS) as RootCallKey[]).filter(
  (call) => !PRINCIPAL_MATRIX.some((line) => (line.rows as readonly string[]).includes(call)),
)

/**
 * Every call the root refuses its principal outright (security design 4), keyed by call, decided once when the root is
 * built: the principal and the options are fixed for the root's life and no call takes either.
 */
export function boundaryRefusals(
  principal: OmoPrincipal,
  facts: RootFacts,
): ReadonlyMap<RootCallKey, OmoFailure["error"]> {
  const refusals = new Map<RootCallKey, OmoFailure["error"]>()
  for (const line of boundaryLines(facts)) {
    // An own cell only: a kind the matrix has no cell for is refused, never read off Object.prototype.
    const cell = Object.hasOwn(line.cells, principal.kind) ? line.cells[principal.kind] : undefined
    if (cell !== undefined && cell.outcome !== "refuse") continue
    const code = cell === undefined ? "sender_not_allowed" : registered(cell.code) ? cell.code : "internal_error"
    for (const row of line.rows as RootCallKey[])
      if (!refusals.has(row))
        refusals.set(row, {
          code,
          message: `${row} is not open to a ${principal.kind} principal (security design ${line.section}).`,
          next_action: OMO_CODE_REGISTRY[code].next_action,
          details: { principal: principal.kind },
        })
  }
  for (const entry of HELD_ALLOWS.filter((held) => held.principal === principal.kind))
    refusals.set(entry.call, {
      code: "sender_not_allowed",
      message: entry.message,
      next_action: entry.next_action,
      details: { principal: principal.kind, reason: "held" },
    })
  for (const call of UNLINED_CALLS) {
    if (refusals.has(call)) continue
    if (PENDING_CELLS.some((pending) => pending.call === call && pending.principal === principal.kind)) continue
    refusals.set(call, {
      code: "sender_not_allowed",
      message: `${call} has no cell for a ${principal.kind} principal in security design 4, so it is refused.`,
      next_action: OMO_CODE_REGISTRY.sender_not_allowed.next_action,
      details: { principal: principal.kind, reason: "no_matrix_cell" },
    })
  }
  return refusals
}

// The input lines a root can decide from the call's own input, without the core: each names the input that puts a call on
// it. When the principal's boundary line also refuses that call, the input line names the case more precisely and its
// cell answers (security design 4.1: `self` is refused to a principal with no session of its own, connector included).
const INPUT_FIRST: Readonly<Record<string, (input: Readonly<Record<string, unknown>>) => boolean>> = {
  "self-address": (input) => input["thread"] === "self",
}

/** Per call, the input line that answers before the principal's boundary refusal when the call's input is on it. */
export function inputFirstRefusals(principal: OmoPrincipal): ReadonlyMap<RootCallKey, CallGate> {
  const gates = new Map<RootCallKey, CallGate>()
  for (const line of PRINCIPAL_MATRIX) {
    const on = INPUT_FIRST[line.slug]
    const cell = Object.hasOwn(line.cells, principal.kind) ? line.cells[principal.kind] : undefined
    if (on === undefined || cell?.outcome !== "refuse" || !registered(cell.code)) continue
    const code = cell.code
    for (const row of line.rows as RootCallKey[])
      gates.set(row, (input) =>
        on(input)
          ? {
              code,
              message: `${row} cannot take this input from a ${principal.kind} principal (security design ${line.section}).`,
              next_action: OMO_CODE_REGISTRY[code].next_action,
              details: { principal: principal.kind },
            }
          : undefined,
      )
  }
  return gates
}
