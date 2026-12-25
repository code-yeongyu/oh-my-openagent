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

const NEEDS_OBSERVE = "needs_observe"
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

/** Who refuses input until a read: the engine that stopped the cell, or, when no engine knows of it, only this side. */
type Holder<E> = E | null

/** One failed input. Its identity tells it from a later one on the same window. */
export interface Unread {
  readonly holder: Holder<object>
}

/** Undefined when `cause` says nothing new about the desktop. */
function holderOf<E>(cause: unknown, engine: E): Holder<E> | undefined {
  if (cause instanceof StaleRefError || cause instanceof StaleHandleError) return null
  // The engine refuses for an earlier stop, which already names the window to read.
  if (cause instanceof EngineRefusal && cause.reason === NEEDS_OBSERVE) return undefined
  if (!(cause instanceof EngineTransportError)) return engine
  if (cause.report && stopsCell(cause.report)) return engine
  return NOT_KNOWN.has(cause.disposition.delivery) ? null : undefined
}

/**
 * Closed by an input that failed or whose effect is not proven, until its window is read again. The engine holds this
 * rule for the answers it gave, and refuses the next input itself. This latch adds what that engine cannot hold: an
 * answer that was lost, an input refused on this side, and everything an engine knew that is gone. A host that
 * replaces its engine passes the same latch on.
 */
export class InputLatch {
  /**
   * The windows to read. Null stands for no window: input to the whole desktop, or input that named a handle or a ref
   * this side does not know and so was never sent. Any read answers that one.
   */
  readonly #unread = new Map<string | null, Unread>()

  /** `answered`: what the reads of the same cell answered, which may go on before its caller has them. */
  assertOpen(engine: object, answered: ReadonlySet<Unread>): void {
    if ([...this.#unread.values()].every((unread) => unread.holder === engine || answered.has(unread))) return
    throw new EngineRefusal({ code: "ControlRequired", reason: NEEDS_OBSERVE, disposition: NOT_SENT })
  }

  close(window: string | null, cause: unknown, engine: object): void {
    const holder = holderOf(cause, engine)
    if (holder !== undefined) this.#unread.set(window, { holder })
  }

  /** What a read of `window` answers, as of now: an input that fails after the read is not in it. */
  answeredBy(window: string | null): Unread[] {
    return [this.#unread.get(window), this.#unread.get(null)].filter((unread) => unread !== undefined)
  }

  /**
   * The caller never got the reads that answer `answered`. The engine that stopped a cell takes such a read for the
   * answer and lets input through again, so from now on this side refuses.
   */
  keep(answered: ReadonlySet<Unread>): void {
    for (const [window, unread] of this.#unread) if (answered.has(unread)) this.#unread.set(window, { holder: null })
  }

  /** The caller has the reads that answer `answered`. */
  open(answered: ReadonlySet<Unread>): void {
    for (const [window, unread] of this.#unread) if (answered.has(unread)) this.#unread.delete(window)
  }
}
