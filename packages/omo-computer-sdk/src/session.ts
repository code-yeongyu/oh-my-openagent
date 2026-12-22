import type { ActionReport, CaptureCaps, MethodResults } from "@oh-my-opencode/omo-computer-protocol"

import { type AppCall, type AppState, appState, giveBack, TurnHandles } from "./apps.ts"
import { type ActionReply, ComputerCellStopped, evidence, InputLatch, stopObservation, stopsCell } from "./cell-stop.ts"
import { fullRead, isAppHandle, isObservation, type ObserveStep, refOf, VisibleContext } from "./context.ts"
import { cancelled, codeOf, EngineRefusal, EngineTransportError, NOT_SENT, StaleRefError } from "./errors.ts"
import { type Picture, takePictures, withCaps } from "./picture.ts"
import { type ComputerStep, type EngineStep, invalidArguments, isInput, prepare } from "./steps.ts"

export type StepResult = MethodResults[EngineStep["method"]]
type StepValue<S extends ComputerStep> = S["method"] extends "apps.get"
  ? AppState
  : NonNullable<MethodResults[S["method"]]>
type Last<S extends readonly ComputerStep[]> = S extends readonly [...ComputerStep[], infer T extends ComputerStep]
  ? T
  : S[number]
type Receipt = ReturnType<typeof evidence> & Awaited<ReturnType<typeof giveBack>>
type Result<V> = Receipt & { readonly value: V; readonly stop: null; readonly picture?: Picture }

/** A host-owned session opened with reportMode: "object": an engine process, or a fake in its place. */
export interface ComputerEngine {
  readonly backend: "child" | "fake"
  /** An aborted signal rejects the call. A result never follows. */
  request(step: EngineStep, signal?: AbortSignal): Promise<StepResult | ActionReply>
}

interface SessionOptions {
  readonly callBudget?: number
  readonly readOnly?: boolean
  /** How large a frame may be, asked for each one: the model that reads it can change. */
  readonly captureCaps?: () => CaptureCaps
  /** The latch of the session this engine continues; a new one by default. */
  readonly latch?: InputLatch
}

/** The engine's own notion of a target that is no window. */
function isGlobal(target: string): boolean {
  return target.toLowerCase() === "desktop" || target.startsWith("display:")
}

function isWindowGone(cause: unknown): boolean {
  return cause instanceof EngineRefusal && cause.code === "WindowNotFound"
}

export function createComputerSdk(
  engine: ComputerEngine,
  { callBudget = 20_000, readOnly = false, captureCaps, latch = new InputLatch() }: SessionOptions = {},
) {
  if (engine.backend !== "fake" && engine.backend !== "child") invalidArguments("A child or fake engine is required")
  if (!Number.isSafeInteger(callBudget) || callBudget < 0) invalidArguments("Invalid call budget")
  let remaining = callBudget
  const context = new VisibleContext()
  const handles = new TurnHandles()

  /** The window `step` names itself or by a handle or a ref. Null for the desktop, and for what this side does not know. */
  function windowOf(step: ComputerStep): string | null {
    const ref = refOf(step)
    const target = ref === undefined && "target" in step.params ? step.params.target : context.windowOf(ref)
    return typeof target !== "string" || isGlobal(target) ? null : handles.windowOf(target)
  }

  /** Sends a step with nothing in it that the caller's context has lost or its turn has ended. */
  async function request(
    step: ComputerStep,
    signal: AbortSignal | undefined,
    onAppCall: (call: AppCall) => void,
  ): Promise<StepResult | ActionReply> {
    if (isInput(step.method)) latch.assertOpen(engine)
    const ref = refOf(step)
    if (ref !== undefined && !context.shows(ref)) throw new StaleRefError(ref)
    if ("target" in step.params && typeof step.params.target === "string") handles.assertUsable(step.params.target)
    if (step.method === "apps.get") {
      const callId = crypto.randomUUID()
      onAppCall({ callId, name: step.params.name })
      return engine.request({ method: step.method, params: handles.wire(step.params, callId) }, signal)
    }
    if (step.method === "capture") return engine.request(withCaps(step, captureCaps?.()), signal)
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
    const appCalls: (AppCall & { readonly index: number })[] = []
    let sent = 0
    let window: string | null = null
    try {
      for (const step of plan) {
        const index = sent++
        // Taken before the call: a compaction or the turn's end during it forgets refs and handles.
        window = windowOf(step)
        const reply = await request(step, signal, (call) => appCalls.push({ ...call, index }))
        if (!isInput(step.method)) {
          if (reply && "report" in reply) throw new TypeError("Unexpected action reply")
          values.push(reply)
          if (step.method === "observe") latch.observed(window)
          if (isAppHandle(reply)) latch.observed(reply.window.id)
          if (isAppHandle(reply) && reply.launch) reports.push(reply.launch)
          continue
        }
        const { report, observation } = reply && "report" in reply ? reply : { report: reply, observation: null }
        if (!report || !("disposition" in report)) throw new TypeError("Missing action report")
        reports.push(report)
        if (stopsCell(report)) {
          throw new ComputerCellStopped(sent, { report, observation }, evidence(toolCallId, reports))
        }
        values.push(report)
      }
      const first = returns === "last" ? plan.length - 1 : 0
      await handOver(plan, values, first, signal)
      const lost = appCalls.filter(({ index }) => index < first)
      const picture = takePictures(values)
      return {
        values,
        stop: null,
        ...evidence(toolCallId, reports),
        ...(await giveBack(engine, lost)),
        ...(picture === undefined ? {} : { picture }),
      }
    } catch (cause) {
      const failed = plan[sent - 1]
      if (failed && isInput(failed.method)) latch.close(window, cause, engine)
      // The caller looked, and there is nothing left to send the input to again.
      if (failed?.method === "observe" && isWindowGone(cause)) latch.observed(window)
      const released = await giveBack(engine, appCalls)
      if (cause instanceof ComputerCellStopped) throw Object.assign(cause, released)
      const host = cause && typeof cause === "object" ? cause : null
      // A cancelled input that still answered was sent. Its report belongs with the others.
      if ((cause instanceof EngineTransportError || cause instanceof EngineRefusal) && cause.report) {
        reports.push(cause.report)
      }
      const name = cause instanceof Error ? cause.name : "Engine refusal"
      throw Object.assign(new Error(`${name} at step ${sent}`, host && "observation" in host ? undefined : { cause }), {
        ...evidence(toolCallId, reports),
        ...released,
        code: codeOf(cause),
        reason: host && "reason" in host ? host.reason : undefined,
        report: host && "report" in host ? host.report : null,
        disposition: host && "disposition" in host ? host.disposition : null,
        delivered: host && "delivered" in host ? host.delivered : null,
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
