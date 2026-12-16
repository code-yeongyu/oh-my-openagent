import type { ActionReport, MethodResults } from "@oh-my-opencode/omo-computer-protocol"

import { type ComputerStep, invalidArguments, prepare } from "./steps.ts"

type Value = MethodResults[ComputerStep["method"]]
type StepValue<S extends ComputerStep> = NonNullable<MethodResults[S["method"]]>
type Last<S extends readonly ComputerStep[]> = S extends readonly [...ComputerStep[], infer T extends ComputerStep]
  ? T
  : S[number]
type Result<V> = ReturnType<typeof evidence> & { readonly value: V; readonly stop: CellStop | null }

/** A host-owned fake session opened with reportMode: "object". No discovery or launcher. */
export interface FakeEngine {
  readonly backend: "fake"
  request(step: ComputerStep): Promise<Value>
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

export function createComputerSdk(engine: FakeEngine, { callBudget = 20_000, readOnly = false }: SessionOptions = {}) {
  if (engine.backend !== "fake") invalidArguments("A fake engine is required")
  if (!Number.isSafeInteger(callBudget) || callBudget < 0) invalidArguments("Invalid call budget")
  let remaining = callBudget

  async function execute(toolCallId: string, steps: readonly ComputerStep[]) {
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
    const values: Value[] = []
    let sent = 0
    let stop: CellStop | null = null
    try {
      for (const step of plan) {
        sent++
        const value = await engine.request(step)
        values.push(value)
        if (step.method === "click" || step.method === "typeText") {
          if (!value || !("disposition" in value)) throw new TypeError("Missing action report")
          reports.push(value)
          if (NOT_HELD.has(value.effect)) {
            stop = { step: sent, effect: value.effect }
            break
          }
        }
      }
      return { values, stop, ...evidence(toolCallId, reports) }
    } catch (cause) {
      const reason = cause instanceof Error ? cause.name : "Engine refusal"
      throw Object.assign(new Error(`${reason} at step ${sent}`, { cause }), {
        code: "COMPUTER_STEP_FAILED",
        step: sent,
        ...evidence(toolCallId, reports),
      })
    } finally {
      remaining += plan.length - sent
    }
  }

  function chain<const S extends readonly ComputerStep[]>(
    toolCallId: string,
    steps: S,
  ): Promise<Result<StepValue<Last<S>>>>
  async function chain(toolCallId: string, steps: readonly ComputerStep[]) {
    const { values, ...receipt } = await execute(toolCallId, steps)
    return { value: values.at(-1), ...receipt }
  }

  function batch<const S extends readonly ComputerStep[]>(
    toolCallId: string,
    steps: S,
  ): Promise<
    Result<{
      readonly [I in keyof S]: StepValue<S[I]>
    }>
  >
  async function batch(toolCallId: string, steps: readonly ComputerStep[]) {
    const { values, ...receipt } = await execute(toolCallId, steps)
    return { value: values, ...receipt }
  }

  return { chain, batch }
}
