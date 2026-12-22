import type { ActionReport, MethodResults, Observation } from "@oh-my-opencode/omo-computer-protocol"

import { type AppState, appState, TurnHandles } from "./apps.ts"
import { fullRead, isAppHandle, isObservation, type ObserveStep, refOf, VisibleContext } from "./context.ts"
import { cancelled, EngineRefusal, EngineTransportError, NOT_SENT, StaleRefError } from "./errors.ts"
import { type ComputerStep, type EngineStep, invalidArguments, prepare } from "./steps.ts"

export type StepResult = MethodResults[EngineStep["method"]]
type StepValue<S extends ComputerStep> = S["method"] extends "apps.get"
  ? AppState
  : NonNullable<MethodResults[S["method"]]>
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
  request(step: EngineStep, signal?: AbortSignal): Promise<StepResult | ActionReply>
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
  const handles = new TurnHandles()

  /** Sends a step with nothing in it that the caller's context has lost or its turn has ended. */
  async function request(
    step: ComputerStep,
    signal: AbortSignal | undefined,
    onAppCall: (callId: string) => void,
  ): Promise<StepResult | ActionReply> {
    const ref = refOf(step)
    if (ref !== undefined && !context.shows(ref)) throw new StaleRefError(ref)
    if ("target" in step.params && typeof step.params.target === "string") handles.assertUsable(step.params.target)
    if (step.method === "apps.get") {
      const callId = crypto.randomUUID()
      onAppCall(callId)
      return engine.request({ method: step.method, params: handles.wire(step.params, callId) }, signal)
    }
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
      // The engine works for it like for any call, so it is charged. The cell may have sent input already, so it is
      // never refused for it: the next cell is.
      remaining = Math.max(0, remaining - 1)
      values[lost.index] = await readFull(lost.step, signal)
    }
    if (signal?.aborted) throw cancelled(signal, NOT_SENT)
    for (const { step, index } of kept) {
      const value = values[index] ?? null
      context.returned(step, value)
      if (!isAppHandle(value)) continue
      handles.returned(value)
      values[index] = appState(value)
    }
  }

  /** Nobody received these apps: the engine drops their handles and frees their windows. */
  async function giveBack(callIds: readonly string[]) {
    for (const callId of callIds) {
      try {
        await engine.request({ method: "apps.release", params: { callId } })
      } catch (error) {
        // An engine that is gone holds nothing.
        if (!(error instanceof EngineTransportError)) throw error
      }
    }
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
    const appCalls = new Map<string, number>()
    let sent = 0
    try {
      for (const step of plan) {
        const index = sent++
        const reply = await request(step, signal, (callId) => appCalls.set(callId, index))
        if (step.method !== "click" && step.method !== "typeText") {
          if (reply && "report" in reply) throw new TypeError("Unexpected action reply")
          values.push(reply)
          if (isAppHandle(reply) && reply.launch) reports.push(reply.launch)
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
      const first = returns === "last" ? plan.length - 1 : 0
      await handOver(plan, values, first, signal)
      await giveBack([...appCalls].flatMap(([callId, index]) => (index < first ? [callId] : [])))
      return { values, stop: null, ...evidence(toolCallId, reports) }
    } catch (cause) {
      await giveBack([...appCalls.keys()])
      if (cause instanceof ComputerCellStopped) throw cause
      const host = cause && typeof cause === "object" ? cause : null
      // A cancelled input that still answered was sent. Its report belongs with the others.
      if ((cause instanceof EngineTransportError || cause instanceof EngineRefusal) && cause.report) {
        reports.push(cause.report)
      }
      const name = cause instanceof Error ? cause.name : "Engine refusal"
      throw Object.assign(new Error(`${name} at step ${sent}`, host && "observation" in host ? undefined : { cause }), {
        ...evidence(toolCallId, reports),
        code: host && "code" in host ? host.code : "COMPUTER_STEP_FAILED",
        reason: host && "reason" in host ? host.reason : undefined,
        report: host && "report" in host ? host.report : null,
        disposition: host && "disposition" in host ? host.disposition : null,
        observation: host && "observation" in host ? stopObservation(host.observation) : null,
        candidates: host && "candidates" in host ? host.candidates : undefined,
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
    /** The caller's turn is over, or the user changed what it may do: its app handles are refused from now on. */
    dropApps: () => handles.end(),
  }
}
