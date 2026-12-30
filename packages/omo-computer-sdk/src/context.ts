import type { AppHandle, Observation } from "@oh-my-opencode/omo-computer-protocol"

import type { ActionReply } from "./cell-stop.ts"
import { EngineTransportError, UNCERTAIN } from "./errors.ts"
import type { StepResult } from "./session.ts"
import type { ComputerStep } from "./steps.ts"

export type ObserveStep = Extract<ComputerStep, { method: "observe" }>

/**
 * One outline line up to its own ref: an optional diff mark, the role and the quoted label. The label
 * is screen text, so a ref inside it, or anywhere after the first one, is not a ref of the outline.
 */
const LINE_REF = /^(?:~ |\+(?:\([^)]*\))? )? *- [^"[]*(?:"(?:[^"\\]|\\.)*" )?\[ref=(s\d+:e\d+)\]/

function lineRefs(text: string | null | undefined): string[] {
  return (text ?? "").split("\n").flatMap((line) => LINE_REF.exec(line)?.[1] ?? [])
}

/** The refs a read shows. Each names the read that shows it, so a ref of another one was not written by the engine. */
function observationRefs({ tree, diff, focused, cuts, generation }: Observation): string[] {
  const lines = [...lineRefs(tree), ...lineRefs(diff)].filter((ref) => ref.startsWith(`s${generation}:`))
  return [...lines, ...(focused ? [focused.ref] : []), ...cuts.map(({ ref }) => ref)]
}

/**
 * What the caller can still read: the snapshots and refs returned to it since its context was last
 * compacted. The engine knows which refs are alive on the screen; only this side knows which ones the
 * caller has not lost. A generation counts per window and an element number per session, so a whole
 * `s<g>:e<n>` token names one read of one element.
 */
export class VisibleContext {
  readonly #baselines = new Map<string, Set<number>>()
  /** Each ref with the target of the read it came from. */
  readonly #refs = new Map<string, string | undefined>()

  forget(): void {
    this.#baselines.clear()
    this.#refs.clear()
  }

  holds(target: string, generation: number): boolean {
    return this.#baselines.get(target)?.has(generation) ?? false
  }

  shows(ref: string): boolean {
    return this.#refs.has(ref)
  }

  windowOf(ref: string | undefined): string | undefined {
    return ref === undefined ? undefined : this.#refs.get(ref)
  }

  /** Whether `value` is a diff against a snapshot the caller no longer has. */
  lost(step: ComputerStep, value: StepResult): boolean {
    if (step.method !== "observe" || !isObservation(value) || typeof value.diff !== "string") return false
    return typeof value.baseline !== "number" || !this.holds(step.params.target, value.baseline)
  }

  /** Records a value at the moment the caller gets it. */
  returned(step: ComputerStep, value: StepResult): void {
    switch (step.method) {
      case "observe":
        if (!isObservation(value)) return
        this.#show(observationRefs(value), step.params.target)
        this.#baseline(step.params.target, value.generation)
        return
      case "apps.get":
        if (!isAppHandle(value)) return
        this.#show(observationRefs(value.observation), value.window.id)
        for (const target of [value.id, value.window.id]) this.#baseline(target, value.observation.generation)
        return
      case "ax.drill":
        if (isObservation(value)) this.#show(observationRefs(value), this.windowOf(step.params.ref))
        return
      case "ax.node":
        if (value && "ref" in value) this.#show([value.ref], this.windowOf(step.params.ref))
        return
      case "ax.children":
        if (Array.isArray(value))
          this.#show(
            value.flatMap((child) => ("ref" in child ? [child.ref] : [])),
            this.windowOf(step.params.ref),
          )
        return
      case "capabilities":
      case "displays":
      case "capture":
      case "typeText":
      case "click":
      case "scroll":
      case "drag":
      case "press":
      case "ax.perform":
      case "ax.setValue":
        return
      default:
        return step satisfies never
    }
  }

  #baseline(target: string, generation: number): void {
    this.#baselines.set(target, (this.#baselines.get(target) ?? new Set()).add(generation))
  }

  #show(refs: readonly string[], window: string | undefined): void {
    for (const ref of refs) this.#refs.set(ref, window)
  }
}

export function isObservation(value: StepResult | ActionReply): value is Observation {
  return value !== null && "generation" in value && "cuts" in value
}

export function isAppHandle(value: StepResult | ActionReply): value is AppHandle {
  return value !== null && "reused" in value
}

/** The reply to `step`, unless it is a diff the step did not ask for: nobody could say what it is against. */
export function onlyAskedDiff<R extends StepResult | ActionReply>(step: ComputerStep, reply: R): R {
  if (!isObservation(reply) || typeof reply.diff !== "string") return reply
  const since = step.method === "observe" ? step.params.since : undefined
  if (since !== undefined && reply.baseline === since) return reply
  throw new EngineTransportError(
    "COMPUTER_PROTOCOL_ERROR",
    `The engine answered ${step.method} with a diff it was not asked for`,
    UNCERTAIN,
  )
}

export function refOf(step: ComputerStep): string | undefined {
  return "ref" in step.params && typeof step.params.ref === "string" ? step.params.ref : undefined
}

/** The same read without its baseline, which the engine answers with the whole tree. */
export function fullRead({ method, params: { since: _since, ...params } }: ObserveStep): ObserveStep {
  return { method, params }
}
