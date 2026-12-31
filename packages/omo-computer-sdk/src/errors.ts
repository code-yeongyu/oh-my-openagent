import type { ActionReport, Disposition } from "@oh-my-opencode/omo-computer-protocol"

export type EngineTransportCode =
  | "COMPUTER_CANCELLED"
  | "COMPUTER_ENGINE_CLOSED"
  | "COMPUTER_ENGINE_EXITED"
  | "COMPUTER_ENGINE_INCOMPATIBLE"
  | "COMPUTER_ENGINE_START_TIMEOUT"
  | "COMPUTER_PROTOCOL_ERROR"
  | "COMPUTER_REQUEST_TOO_LARGE"
  | "COMPUTER_RESPONSE_TOO_LARGE"

export const NOT_SENT: Disposition = { delivery: "not_delivered", retry: "safe" }
/** The request left this process and no usable reply came back, so a resend could act twice. */
export const UNCERTAIN: Disposition = { delivery: "delivery_uncertain", retry: "unsafe" }

/** How far an input got: `count` of its `of` events or characters went out. */
export interface Delivered {
  readonly count: number
  readonly of: number
}

/** The transport ended a call; the engine did not refuse it. */
export class EngineTransportError extends Error {
  readonly code: EngineTransportCode
  readonly disposition: Disposition
  /** What a cancelled call had already done, when the engine still said so. */
  readonly report: ActionReport | null
  /** The same for an input the engine stopped midway. */
  readonly delivered: Delivered | null

  constructor(
    code: EngineTransportCode,
    message: string,
    disposition: Disposition,
    options: {
      readonly cause?: unknown
      readonly report?: ActionReport | null
      readonly delivered?: Delivered | undefined
    } = {},
  ) {
    super(message, "cause" in options ? { cause: options.cause } : undefined)
    this.name = "EngineTransportError"
    this.code = code
    this.disposition = disposition
    this.report = options.report ?? null
    this.delivered = options.delivered ?? null
  }
}

export function cancelled(
  signal: AbortSignal | undefined,
  disposition: Disposition,
  report: ActionReport | null = null,
  delivered?: Delivered,
): EngineTransportError {
  return new EngineTransportError("COMPUTER_CANCELLED", "The call was cancelled", disposition, {
    cause: signal?.reason,
    report,
    delivered,
  })
}

/** The error's own code, or the one of a step that failed without naming any. */
export function codeOf(error: unknown): unknown {
  return error && typeof error === "object" && "code" in error ? error.code : "COMPUTER_STEP_FAILED"
}

/** A ref the caller was not shown since its context was last compacted. It never reaches the engine. */
export class StaleRefError extends Error {
  readonly code = "COMPUTER_STALE_REF"
  readonly disposition = NOT_SENT

  constructor(ref: string) {
    super(`${ref} is not in the current context; observe the window again`)
    this.name = "StaleRefError"
  }
}

/** An app handle of an earlier turn, or one the caller was never given. It never reaches the engine. */
export class StaleHandleError extends Error {
  readonly code = "COMPUTER_STALE_HANDLE"
  readonly disposition = NOT_SENT

  constructor(handle: string) {
    super(`${handle} is not a handle of this turn; call getApp again`)
    this.name = "StaleHandleError"
  }
}

/** The engine's own refusal of a call. */
export class EngineRefusal extends Error {
  readonly code: string
  readonly reason: string | null
  /** Null when the engine named none; the caller must not read that as safe to resend. */
  readonly disposition: Disposition | null
  /** Present only when the engine attached a fresh read; the SDK keeps its generation, not its contents. */
  declare readonly observation?: unknown
  /** What an ambiguous name fits, for the caller to choose from. */
  declare readonly candidates?: readonly unknown[]
  /** What the call had already done when it was refused. */
  declare readonly report?: ActionReport
  /** How far an input got before it was stopped. */
  declare readonly delivered?: Delivered

  constructor(refusal: {
    readonly code: string
    readonly reason: string | null
    readonly disposition: Disposition | null
    readonly observation?: unknown
    readonly candidates?: readonly unknown[]
    readonly report?: ActionReport
    readonly delivered?: Delivered
  }) {
    super(refusal.reason === null ? refusal.code : `${refusal.code}: ${refusal.reason}`)
    this.name = "EngineRefusal"
    this.code = refusal.code
    this.reason = refusal.reason
    this.disposition = refusal.disposition
    if (refusal.observation !== undefined) this.observation = refusal.observation
    if (refusal.candidates !== undefined) this.candidates = refusal.candidates
    if (refusal.report !== undefined) this.report = refusal.report
    if (refusal.delivered !== undefined) this.delivered = refusal.delivered
  }
}
