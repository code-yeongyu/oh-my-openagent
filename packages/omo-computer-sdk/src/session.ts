import type { ActionReport, MethodResults, Observation } from "@oh-my-opencode/omo-computer-protocol"

import { fullRead, isObservation, type ObserveStep, refOf, VisibleContext } from "./context.ts"
import { EngineTransportError, StaleRefError } from "./errors.ts"
import { type ComputerStep, invalidArguments, prepare } from "./steps.ts"

export type StepResult = MethodResults[ComputerStep["method"]]
type StepValue<S extends ComputerStep> = NonNullable<MethodResults[S["method"]]>
type Last<S extends readonly ComputerStep[]> = S extends readonly [...ComputerStep[], infer T extends ComputerStep]
  ? T
  : S[number]
type Result<V> = ReturnType<typeof evidence> & { readonly value: V; readonly stop: null }

/** The report's own observation field marks untrusted text, not a snapshot. */
export interface ActionReply {
  readonly report: ActionReport
  readonly observation: Pick<Observation, "generation"> | null
}

/** A host-owned session opened with reportMode: "object": an engine process, or a fake in its place. */
export interface ComputerEngine {
  readonly backend: "child" | "fake"
  /** An aborted signal rejects the call. A result never follows. */
  request(step: ComputerStep, signal?: AbortSignal): Promise<StepResult | ActionReply>
}

interface SessionOptions {
  readonly callBudget?: number
  readonly readOnly?: boolean
}

/** The first action whose effect did not hold; the cell sends nothing after it. */
export interface CellStop {
  readonly step: number
  readonly effect: ActionReport["effect"]
}

// `unverifiable` is what every send reports until read-backs exist, so it does not stop a cell.
const NOT_HELD: ReadonlySet<ActionReport["effect"]> = new Set(["partial", "suspected_noop", "refused"])

function evidence(toolCallId: string, reports: readonly ActionReport[]) {
  return {
    toolCallId,
    report: reports.at(-1) ?? null,
    reports,
    auditIds: reports.flatMap((report) => report.auditIds ?? []),
  }
}

/** Error receipts carry freshness, not screen contents. Read explicitly for the full observation. */
function stopObservation(value: unknown): { readonly generation: number } | null {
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
    this.observation = stopObservation(reply.observation)
    this.toolCallId = receipt.toolCallId
    this.reports = receipt.reports
    this.auditIds = receipt.auditIds
  }
}

export function createComputerSdk(
  engine: ComputerEngine,
  { callBudget = 20_000, readOnly = false }: SessionOptions = {},
) {
  if (engine.backend !== "fake" && engine.backend !== "child") invalidArguments("A child or fake engine is required")
  if (!Number.isSafeInteger(callBudget) || callBudget < 0) invalidArguments("Invalid call budget")
  let remaining = callBudget
  const context = new VisibleContext()

  /** Sends a step with nothing in it that the caller's context has lost. */
  async function request(step: ComputerStep, signal?: AbortSignal): Promise<StepResult | ActionReply> {
    const ref = refOf(step)
    if (ref !== undefined && !context.shows(ref)) throw new StaleRefError(ref)
    if (step.method !== "observe") return engine.request(step, signal)
    const { target, since } = step.params
    return since === undefined || context.holds(target, since) ? engine.request(step, signal) : readFull(step, signal)
  }

  async function readFull(step: ObserveStep, signal?: AbortSignal): Promise<StepResult> {
    const reply = await engine.request(fullRead(step), signal)
    if (!isObservation(reply)) throw new TypeError("Missing observation")
    return { ...reply, diffFallback: "since_expired" }
  }

  /** The caller is about to get the values from `first` on. Only those count as seen. */
  async function handOver(plan: readonly ComputerStep[], values: StepResult[], first: number, signal?: AbortSignal) {
    const kept = plan.slice(first).map((step, offset) => ({ step, index: first + offset }))
    // A compaction may have overtaken a diff that was already read. A full read needs no baseline.
    for (;;) {
      const lost = kept.find(({ step, index }) => context.lost(step, values[index] ?? null))
      if (lost?.step.method !== "observe") break
      values[lost.index] = await readFull(lost.step, signal)
    }
    for (const { step, index } of kept) context.returned(step, values[index] ?? null)
  }

  async function execute(
    toolCallId: string,
    steps: readonly ComputerStep[],
    signal: AbortSignal | undefined,
    returns: "last" | "all",
  ) {
    if (typeof toolCallId !== "string" || !toolCallId.trim()) invalidArguments("Missing tool call ID")
    const plan = prepare(steps, readOnly)
    if (plan.length > remaining) {
      throw Object.assign(new RangeError("Session call budget exceeded"), {
        code: "COMPUTER_CALL_BUDGET_EXCEEDED",
        toolCallId,
      })
    }
    // Reserve before yielding so concurrent calls cannot both spend the same slot.
    remaining -= plan.length
    const reports: ActionReport[] = []
    const values: StepResult[] = []
    let sent = 0
    try {
      for (const step of plan) {
        sent++
        const reply = await request(step, signal)
        if (step.method !== "click" && step.method !== "typeText") {
          if (reply && "report" in reply) throw new TypeError("Unexpected action reply")
          values.push(reply)
          continue
        }
        const { report, observation } = reply && "report" in reply ? reply : { report: reply, observation: null }
        if (!report || !("disposition" in report)) throw new TypeError("Missing action report")
        reports.push(report)
        if (NOT_HELD.has(report.effect) || report.disposition.delivery === "delivery_uncertain") {
          throw new ComputerCellStopped(sent, { report, observation }, evidence(toolCallId, reports))
        }
        values.push(report)
      }
      await handOver(plan, values, returns === "last" ? plan.length - 1 : 0, signal)
      return { values, stop: null, ...evidence(toolCallId, reports) }
    } catch (cause) {
      if (cause instanceof ComputerCellStopped) throw cause
      const host = cause && typeof cause === "object" ? cause : null
      // A cancelled input that still answered was sent. Its report belongs with the others.
      if (cause instanceof EngineTransportError && cause.report) reports.push(cause.report)
      const name = cause instanceof Error ? cause.name : "Engine refusal"
      throw Object.assign(new Error(`${name} at step ${sent}`, host && "observation" in host ? undefined : { cause }), {
        ...evidence(toolCallId, reports),
        code: host && "code" in host ? host.code : "COMPUTER_STEP_FAILED",
        reason: host && "reason" in host ? host.reason : undefined,
        report: host && "report" in host ? host.report : null,
        disposition: host && "disposition" in host ? host.disposition : null,
        observation: host && "observation" in host ? stopObservation(host.observation) : null,
        step: sent,
      })
    } finally {
      remaining += plan.length - sent
    }
  }

  function chain<const S extends readonly ComputerStep[]>(
    toolCallId: string,
    steps: S,
    signal?: AbortSignal,
  ): Promise<Result<StepValue<Last<S>>>>
  async function chain(toolCallId: string, steps: readonly ComputerStep[], signal?: AbortSignal) {
    const { values, ...receipt } = await execute(toolCallId, steps, signal, "last")
    return { value: values.at(-1), ...receipt }
  }

  function batch<const S extends readonly ComputerStep[]>(
    toolCallId: string,
    steps: S,
    signal?: AbortSignal,
  ): Promise<
    Result<{
      readonly [I in keyof S]: StepValue<S[I]>
    }>
  >
  async function batch(toolCallId: string, steps: readonly ComputerStep[], signal?: AbortSignal) {
    const { values, ...receipt } = await execute(toolCallId, steps, signal, "all")
    return { value: values, ...receipt }
  }

  return {
    chain,
    batch,
    /** The host compacted the caller's context: no earlier snapshot is a baseline and no earlier ref is usable. */
    contextCompacted: () => context.forget(),
  }
}
