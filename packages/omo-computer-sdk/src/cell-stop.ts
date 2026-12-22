import type { ActionReport, Observation } from "@oh-my-opencode/omo-computer-protocol"

import { EngineRefusal, EngineTransportError, NOT_SENT, StaleHandleError, StaleRefError } from "./errors.ts"

/** The report's own observation field marks untrusted text, not a snapshot. */
export interface ActionReply {
  readonly report: ActionReport
  readonly observation: Pick<Observation, "generation"> | null
}

/** The first action whose effect did not hold; the cell sends nothing after it. */
export interface CellStop {
  readonly step: number
  readonly effect: ActionReport["effect"]
}

const NOT_HELD: ReadonlySet<ActionReport["effect"]> = new Set(["partial", "suspected_noop", "refused"])
const NOT_KNOWN: ReadonlySet<ActionReport["disposition"]["delivery"]> = new Set(["delivery_uncertain", "unknown"])

/**
 * Whether nothing may follow `report` in its cell. The engine says so itself where it read the target; the rest is
 * what a report means on its own. A plain `unverifiable` click or key does not stop a cell.
 */
export function stopsCell({ cellStop, effect, disposition }: ActionReport): boolean {
  return cellStop != null || NOT_HELD.has(effect) || NOT_KNOWN.has(disposition.delivery)
}

export function evidence(toolCallId: string, reports: readonly ActionReport[]) {
  return {
    toolCallId,
    report: reports.at(-1) ?? null,
    reports,
    auditIds: reports.flatMap((report) => report.auditIds ?? []),
  }
}

/** Error receipts carry freshness, not screen contents. Read explicitly for the full observation. */
export function stopObservation(value: unknown): { readonly generation: number } | null {
  if (!value || typeof value !== "object" || !("generation" in value)) return null
  const { generation } = value
  return typeof generation === "number" && Number.isSafeInteger(generation) && generation >= 0 ? { generation } : null
}

export class ComputerCellStopped extends Error {
  readonly code = "COMPUTER_CELL_STOPPED"
  readonly stop: CellStop
  readonly step: number
  readonly report: ActionReport
  readonly observation: Pick<Observation, "generation"> | null
  readonly toolCallId: string
  readonly reports: readonly ActionReport[]
  readonly auditIds: string[]

  constructor(step: number, reply: ActionReply, receipt: ReturnType<typeof evidence>) {
    super(`Computer cell stopped at step ${step}`)
    this.name = "ComputerCellStopped"
    this.step = step
    this.stop = { step, effect: reply.report.effect }
    this.report = reply.report
    this.observation = stopObservation(reply.observation ?? reply.report.cellStop)
    this.toolCallId = receipt.toolCallId
    this.reports = receipt.reports
    this.auditIds = receipt.auditIds
  }
}

/**
 * The engine refuses input after every answer of its own that stops a cell. This latch holds the same rule for what the
 * engine never knew: an answer that was lost, and an input this side refused. A host that replaces its engine passes
 * the same latch on, because the new engine knows nothing of the old one's input.
 */
export class InputLatch {
  /** The window to read; null when any read will do, because the failed input named none. */
  #waitsFor: string | null | undefined

  assertOpen(): void {
    if (this.#waitsFor === undefined) return
    throw new EngineRefusal({
      code: "ControlRequired",
      reason: "needs_observe",
      disposition: NOT_SENT,
    })
  }

  close(window: string | null, cause: unknown): void {
    const lost = cause instanceof EngineTransportError && NOT_KNOWN.has(cause.disposition.delivery)
    const refusedHere = cause instanceof StaleRefError || cause instanceof StaleHandleError
    if (lost || refusedHere) this.#waitsFor = window
  }

  observed(window: string): void {
    if (this.#waitsFor === null || this.#waitsFor === window) this.#waitsFor = undefined
  }
}
