import {
  type ActionReport,
  type Disposition,
  type EngineFields,
  type EngineLine,
  isFields,
  type Limits,
  type MethodResults,
} from "@oh-my-opencode/omo-computer-protocol"

import { type Delivered, EngineRefusal } from "./errors.ts"
import type { EngineStep } from "./steps.ts"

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

function isDelivered(value: unknown): value is Delivered {
  return isFields(value) && Number.isSafeInteger(value.count) && Number.isSafeInteger(value.of)
}

function isRefHolder(value: unknown): boolean {
  return isFields(value) && typeof value.ref === "string"
}

function isText(value: unknown): boolean {
  return value === undefined || value === null || typeof value === "string"
}

/** Checks what a later diff or ref is judged on. */
function isObservation(value: unknown): boolean {
  return (
    isFields(value) &&
    Number.isSafeInteger(value.generation) &&
    isText(value.tree) &&
    isText(value.diff) &&
    (value.focused === undefined || value.focused === null || isRefHolder(value.focused)) &&
    Array.isArray(value.cuts) &&
    value.cuts.every(isRefHolder)
  )
}

function isAppHandle(value: unknown): boolean {
  return (
    isFields(value) &&
    typeof value.id === "string" &&
    isFields(value.window) &&
    typeof value.window.id === "string" &&
    typeof value.window.app === "string" &&
    typeof value.window.appKey === "string" &&
    (value.launch === undefined || value.launch === null || isActionReport(value.launch)) &&
    isObservation(value.observation)
  )
}

/** What the question for the foreground reads of a window. */
export function isWindowList(value: unknown): value is readonly { readonly app: string; readonly focused: boolean }[] {
  return (
    Array.isArray(value) &&
    value.every((window) => isFields(window) && typeof window.app === "string" && typeof window.focused === "boolean")
  )
}

/** What the engine answers a request with. */
export type Reply = Exclude<EngineLine, { kind: "notification" }>

type StepMethod = EngineStep["method"]

/** Whether `result` has the shape `method` answers with. */
export function isStepResult(method: StepMethod, result: unknown): result is MethodResults[StepMethod] {
  switch (method) {
    case "click":
    case "scroll":
    case "drag":
    case "typeText":
    case "press":
    case "ax.perform":
    case "ax.setValue":
      return isActionReport(result)
    case "apps.get":
      return isAppHandle(result)
    case "apps.release":
      return result === null
    case "displays":
      return Array.isArray(result) && result.every(isFields)
    case "ax.children":
      return Array.isArray(result) && result.every(isRefHolder)
    case "ax.node":
      return isRefHolder(result)
    case "observe":
    case "ax.drill":
      return isObservation(result)
    case "capabilities":
    case "capture":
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
    ...(Array.isArray(data.candidates) ? { candidates: data.candidates } : {}),
    ...(isActionReport(data.report) ? { report: data.report } : {}),
    ...(isDelivered(data.delivered) ? { delivered: data.delivered } : {}),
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
