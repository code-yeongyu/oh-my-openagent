import {
  type ActionReport,
  type Disposition,
  type EngineFields,
  type EngineLine,
  isFields,
  type Limits,
  type MethodResults,
} from "@oh-my-opencode/omo-computer-protocol"

import { EngineRefusal } from "./errors.ts"
import type { ComputerStep } from "./steps.ts"

const EFFECTS: ReadonlySet<unknown> = new Set<ActionReport["effect"]>([
  "confirmed",
  "observed",
  "partial",
  "unverifiable",
  "suspected_noop",
  "no_change",
  "refused",
])

/** The engine's seven valid pairs, as `delivery/retry`. */
const DISPOSITIONS: ReadonlySet<string> = new Set<DispositionPair>([
  "not_delivered/safe",
  "not_delivered/after_user",
  "delivery_uncertain/unsafe",
  "delivery_uncertain/unknown",
  "delivered_unverified/unsafe",
  "delivered_verified/unsafe",
  "unknown/unknown",
])
type DispositionPair = Disposition extends infer D
  ? D extends Disposition
    ? `${D["delivery"]}/${D["retry"]}`
    : never
  : never

function isDisposition(value: unknown): value is Disposition {
  return isFields(value) && DISPOSITIONS.has(`${value.delivery}/${value.retry}`)
}

/** Checks what the SDK decides on. An effect it does not know must not read as input that held. */
function isActionReport(value: unknown): value is ActionReport {
  return (
    isFields(value) &&
    EFFECTS.has(value.effect) &&
    isDisposition(value.disposition) &&
    Array.isArray(value.auditIds) &&
    value.auditIds.every((id) => typeof id === "string" && id.length > 0)
  )
}

type StepMethod = ComputerStep["method"]

/** Whether `result` has the shape `method` answers with. */
export function isStepResult(method: StepMethod, result: unknown): result is MethodResults[StepMethod] {
  switch (method) {
    case "click":
    case "typeText":
      return isActionReport(result)
    case "displays":
    case "ax.children":
      return Array.isArray(result) && result.every(isFields)
    case "capabilities":
    case "capture":
    case "observe":
    case "ax.node":
    case "ax.drill":
      return isFields(result)
    default:
      return method satisfies never
  }
}

export function refusal({ rpcCode, data }: Extract<EngineLine, { kind: "refusal" }>): EngineRefusal {
  return new EngineRefusal({
    code: typeof data.code === "string" ? data.code : `JSONRPC_${rpcCode}`,
    reason: typeof data.reason === "string" ? data.reason : null,
    disposition: isDisposition(data.disposition) ? data.disposition : null,
    ...(data.observation === undefined ? {} : { observation: data.observation }),
  })
}

const PROTOCOL_VERSION = "1"
const ABI_LINE = /^omo-computer\/1(\.|$)/

/** The limits of an engine this SDK can talk to, or `null` when it speaks another protocol. */
export function acceptHello(hello: unknown): Limits | null {
  if (!isFields(hello) || hello.protocolVersion !== PROTOCOL_VERSION) return null
  if (typeof hello.abi !== "string" || !ABI_LINE.test(hello.abi)) return null
  return isFields(hello.limits) ? limits(hello.limits) : null
}

function limits({ maxRequestBytes, maxResponseBytes, maxFrameBytes }: EngineFields): Limits | null {
  return isLimit(maxRequestBytes) && isLimit(maxResponseBytes) && isLimit(maxFrameBytes)
    ? { maxRequestBytes, maxResponseBytes, maxFrameBytes }
    : null
}

function isLimit(value: unknown): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value > 0
}
