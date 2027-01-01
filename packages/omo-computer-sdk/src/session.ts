import type { ActionReport, CaptureCaps, MethodResults, Observation } from "@oh-my-opencode/omo-computer-protocol"

import { type AppCall, type AppState, appState, giveBack, TurnHandles } from "./apps.ts"
import {
  type ActionReply,
  ComputerCellStopped,
  evidence,
  InputLatch,
  stopObservation,
  stopsCell,
  type Unread,
} from "./cell-stop.ts"
import {
  fullRead,
  isAppHandle,
  isObservation,
  type ObserveStep,
  onlyAskedDiff,
  refOf,
  VisibleContext,
} from "./context.ts"
import { cancelled, codeOf, EngineRefusal, EngineTransportError, NOT_SENT, StaleRefError } from "./errors.ts"
import { type Picture, takePictures, withCaps } from "./picture.ts"
import { type ComputerStep, type EngineStep, invalidArguments, isInput, prepare } from "./steps.ts"

export type StepResult = MethodResults[EngineStep["method"]]
type StepValues = Omit<MethodResults, "observe"> & { readonly observe: ReturnedObservation }
type StepValue<S extends ComputerStep> = S["method"] extends "apps.get"
  ? AppState
  : NonNullable<StepValues[S["method"]]>
type Last<S extends readonly ComputerStep[]> = S extends readonly [...ComputerStep[], infer T extends ComputerStep]
  ? T
  : S[number]
type Receipt = ReturnType<typeof evidence> & Awaited<ReturnType<typeof giveBack>>
type Result<V> = Receipt & { readonly value: V; readonly stop: null; readonly picture?: Picture }

/**
 * The caller's own last step with a finished result: whatever may still keep it from the caller belongs in here. The
 * result counts as received only once this returned; when it throws, the call failed and its apps are given back.
 * Nothing is read after it: a host may end here what allowed the call to read.
 */
export type Accept = (result: Result<unknown>) => void | Promise<void>

/** What an `observe` step of a cell returns. */
export interface ReturnedObservation extends Observation {
  /**
   * Set only when this read was not taken at its own place in the cell: it shows the window after step
   * `readAfterStep` (counted from 1), with the effect of every input up to there. That happens when the host compacts
   * the context after a diff was read and before the cell returned. Do not compare it with a later read as the state
   * before that input.
   */
  readonly readAfterStep?: number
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
  /** How large a frame may be, asked for each one: the model that reads it can change. */
  readonly captureCaps?: () => CaptureCaps
  /** The latch of the session this engine continues; a new one by default. */
  readonly latch?: InputLatch
}

/** A step whose value goes to the caller. */
interface Kept {
  readonly step: ComputerStep
  readonly appCall: AppCall | undefined
  /** What the full read says that takes the place of a diff the compaction overtook. */
  readonly late: Pick<ReturnedObservation, "readAfterStep">
  value: StepResult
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
    const ref = refOf(step)
    if (ref !== undefined && !context.shows(ref)) throw new StaleRefError(ref)
    if ("target" in step.params && typeof step.params.target === "string") handles.assertUsable(step.params.target)
    if (step.method === "apps.get") {
      const call = handles.call(step.params)
      onAppCall(call)
      const params = { ...step.params, callId: call.callId, runGeneration: call.turn }
      return engine.request({ method: step.method, params }, signal)
    }
    if (step.method === "capture") return engine.request(withCaps(step, captureCaps?.()), signal)
    if (step.method !== "observe") return onlyAskedDiff(step, await engine.request(step, signal))
    const { target, since } = step.params
    if (since !== undefined && !context.holds(target, since)) return readFull(step, signal)
    return onlyAskedDiff(step, await engine.request(step, signal))
  }

  async function readFull(step: ObserveStep, signal?: AbortSignal): Promise<Observation> {
    const full = fullRead(step)
    const reply = onlyAskedDiff(full, await engine.request(full, signal))
    if (!isObservation(reply)) throw new TypeError("Missing observation")
    return { ...reply, diffFallback: "since_expired" }
  }

  /**
   * The caller gets the `kept` values. Only those count as seen, and only once `accept` took them. Nothing after that
   * can fail, so a call either hands its apps over or throws.
   */
  async function handOver(
    kept: readonly Kept[],
    accept: (values: readonly unknown[]) => void | Promise<void>,
    signal: AbortSignal | undefined,
  ): Promise<readonly unknown[]> {
    const lostDiff = () => kept.find(({ step, value }) => context.lost(step, value))
    const assertWanted = () => {
      if (signal?.aborted) throw cancelled(signal, NOT_SENT)
      for (const { value, appCall } of kept) if (isAppHandle(value) && appCall) handles.assertCurrent(value, appCall)
    }
    // A compaction may have overtaken a diff that was already read. A full read needs no baseline, so each is read
    // again at most once.
    for (let lost = lostDiff(); lost?.step.method === "observe"; lost = lostDiff()) {
      // The engine works for it like for any call, so it is charged. The cell may have sent input already, so it is
      // never refused for it: the next cell is.
      remaining = Math.max(0, remaining - 1)
      lost.value = { ...(await readFull(lost.step, signal)), ...lost.late }
    }
    assertWanted()
    const taken = kept.map(({ value }) => (isAppHandle(value) ? appState(value) : value))
    await accept(taken)
    if (lostDiff()) throw new StaleRefError("The snapshot of this diff")
    assertWanted()
    for (const { step, value } of kept) {
      context.returned(step, value)
      if (isAppHandle(value)) handles.returned(value)
    }
    return taken
  }

  async function execute(
    toolCallId: string,
    steps: readonly ComputerStep[],
    signal: AbortSignal | undefined,
    returns: "last" | "all",
    accept: Accept | undefined,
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
    const answered = new Set<Unread>()
    let ran = false
    try {
      for (const step of plan) {
        const index = sent++
        // Taken before the call: a compaction or the turn's end during it forgets refs and handles.
        window = windowOf(step)
        if (isInput(step.method)) latch.assertOpen(engine, answered)
        const reply = await request(step, signal, (call) => appCalls.push({ ...call, index }))
        if (!isInput(step.method)) {
          if (reply && "report" in reply) throw new TypeError("Unexpected action reply")
          values.push(reply)
          const read = isAppHandle(reply) ? reply.window.id : window
          if (step.method === "observe" || isAppHandle(reply)) {
            for (const unread of latch.answeredBy(read)) answered.add(unread)
          }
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
      ran = true
      const first = returns === "last" ? plan.length - 1 : 0
      const lost = appCalls.filter(({ index }) => index < first)
      const picture = takePictures(values)
      const receipt = {
        stop: null,
        ...evidence(toolCallId, reports),
        ...(await giveBack(engine, lost)),
        ...(picture === undefined ? {} : { picture }),
      }
      const kept = plan.slice(first).map((step, offset): Kept => {
        const index = first + offset
        return {
          step,
          value: values[index] ?? null,
          appCall: appCalls.find((call) => call.index === index),
          late: index + 1 < plan.length ? { readAfterStep: plan.length } : {},
        }
      })
      const result = (taken: readonly unknown[]) => ({ value: returns === "last" ? taken[0] : taken, ...receipt })
      const taken = await handOver(kept, (values) => accept?.(result(values)), signal)
      latch.open(answered)
      return result(taken)
    } catch (cause) {
      latch.keep(answered)
      // Once every step ran, only the delivery can fail. The error then names what was sent, so no input is in doubt.
      const failed = ran ? undefined : plan[sent - 1]
      if (failed && isInput(failed.method)) latch.close(window, cause, engine)
      // The caller looked, and there is nothing left to send the input to again.
      if (failed?.method === "observe" && isWindowGone(cause)) latch.open(new Set(latch.answeredBy(window)))
      const released = await giveBack(engine, appCalls)
      if (cause instanceof ComputerCellStopped) throw Object.assign(cause, released)
      const host = cause && typeof cause === "object" ? cause : null
      // A cancelled input that still answered was sent. Its report belongs with the others.
      if ((cause instanceof EngineTransportError || cause instanceof EngineRefusal) && cause.report) {
        reports.push(cause.report)
      }
      // Every step is done, so what failed after them must not lend its disposition to the input that went out.
      const input = ran ? reports.findLast(({ disposition }) => disposition.delivery !== "not_delivered") : undefined
      const name = cause instanceof Error ? cause.name : "Engine refusal"
      // After the last step only the delivery can fail, and that is no step's fault.
      const message = ran && cause instanceof Error ? cause.message : `${name} at step ${sent}`
      throw Object.assign(new Error(message, host && "observation" in host ? undefined : { cause }), {
        ...evidence(toolCallId, reports),
        ...released,
        code: codeOf(cause),
        reason: host && "reason" in host ? host.reason : undefined,
        ...(input
          ? { report: input }
          : host && "report" in host
            ? { report: host.report }
            : ran
              ? {}
              : { report: null }),
        disposition: input?.disposition ?? (host && "disposition" in host ? host.disposition : null),
        delivered: host && "delivered" in host ? host.delivered : null,
        observation: host && "observation" in host ? stopObservation(host.observation) : null,
        candidates: host && "candidates" in host ? host.candidates : undefined,
        step: ran ? null : sent,
      })
    } finally {
      remaining += plan.length - sent
    }
  }

  function chain<const S extends readonly ComputerStep[]>(
    toolCallId: string,
    steps: S,
    signal?: AbortSignal,
    accept?: Accept,
  ): Promise<Result<StepValue<Last<S>>>>
  function chain(toolCallId: string, steps: readonly ComputerStep[], signal?: AbortSignal, accept?: Accept) {
    return execute(toolCallId, steps, signal, "last", accept)
  }

  function batch<const S extends readonly ComputerStep[]>(
    toolCallId: string,
    steps: S,
    signal?: AbortSignal,
    accept?: Accept,
  ): Promise<
    Result<{
      readonly [I in keyof S]: StepValue<S[I]>
    }>
  >
  function batch(toolCallId: string, steps: readonly ComputerStep[], signal?: AbortSignal, accept?: Accept) {
    return execute(toolCallId, steps, signal, "all", accept)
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
