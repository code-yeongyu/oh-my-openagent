import {
  type AppsGetParams,
  type AppsReleaseParams,
  type CaptureCaps,
  classifyCallChain,
  isFields,
  type MethodParams,
} from "@oh-my-opencode/omo-computer-protocol"

// Only methods implemented by the fake stdio router, with authority fields kept host-side.
type Inputs = {
  capabilities: MethodParams["capabilities"]
  displays: MethodParams["displays"]
  /** An app by its exact name or key; `window` picks one of the candidates of an ambiguous name. */
  "apps.get": Pick<AppsGetParams, "name" | "window">
  capture: Pick<MethodParams["capture"], "target">
  observe: Pick<MethodParams["observe"], "target"> & {
    screenshot?: boolean
    /** The generation of an observation this session returned: the reply is a diff when one is shorter and lossless. */
    since?: number
    /** Only the elements that match, each with all its ancestors. */
    query?: string
    /** Every observe waits for quiet first. This changes how long, never what quiet means. */
    settle?: { quietMs?: number; timeoutMs?: number }
  }
  "ax.node": MethodParams["ax.node"]
  "ax.children": MethodParams["ax.children"]
  "ax.drill": Pick<MethodParams["ax.drill"], "ref">
  typeText: MethodParams["typeText"]
  click: {
    x: number
    y: number
    target: string
    count?: 1 | 2
    button?: NonNullable<MethodParams["click"]["button"]>
  }
  /** Pixels, positive right and down. A wheel notch is 40. */
  scroll: Pick<MethodParams["scroll"], "target" | "x" | "y"> & { dx: number; dy: number }
  /** One press from start to end: the engine releases the button however the call ends. */
  drag: Pick<MethodParams["drag"], "target" | "from" | "to"> & {
    button?: NonNullable<MethodParams["drag"]["button"]>
  }
  /** Keys to the focus of a window. It never stands in for an element's action. */
  press: { target: string; chord: string }
  /** An element's own action over accessibility. It never falls back to a key or the pointer. */
  "ax.perform": MethodParams["ax.perform"]
  "ax.setValue": Pick<MethodParams["ax.setValue"], "ref" | "value">
}

export type ComputerStep = {
  [M in keyof Inputs]: { readonly method: M; readonly params: Readonly<Inputs[M]> }
}[keyof Inputs]

/** What the SDK sends: the caller's steps with the call's own facts, and the release of an app nobody received. */
export type EngineStep =
  | Exclude<ComputerStep, { method: "apps.get" }>
  | { readonly method: "capture"; readonly params: { readonly target: string; readonly caps: CaptureCaps } }
  | { readonly method: "apps.get"; readonly params: AppsGetParams }
  | { readonly method: "apps.release"; readonly params: AppsReleaseParams }

const INPUTS = ["click", "scroll", "drag", "typeText", "press", "ax.perform", "ax.setValue"] as const
export type InputMethod = (typeof INPUTS)[number]

/** Whether the engine answers `method` with the report of an input it sent. */
export function isInput(method: string): method is InputMethod {
  return INPUTS.some((input) => input === method)
}

export function invalidArguments(reason: string): never {
  throw Object.assign(new TypeError(reason), { code: "COMPUTER_INVALID_ARGUMENTS" })
}

function keys(params: object, ...allowed: string[]): boolean {
  return Object.keys(params).every((key) => allowed.includes(key))
}

function identifier(value: unknown): boolean {
  return typeof value === "string" && value.trim().length > 0
}

function count(value: unknown): boolean {
  return value === undefined || (Number.isSafeInteger(value) && Number(value) >= 0)
}

function point(value: unknown): boolean {
  return isFields(value) && keys(value, "x", "y") && Number.isFinite(value.x) && Number.isFinite(value.y)
}

function button(value: unknown): boolean {
  return value === undefined || value === "left" || value === "middle" || value === "right"
}

/** The longest settle the engine takes: the `maximum` of `SettleOptions` in its schema. */
export const MAX_SETTLE_MS = 120_000

function settle(value: unknown): boolean {
  if (value === undefined) return true
  if (!isFields(value) || !keys(value, "quietMs", "timeoutMs")) return false
  return [value.quietMs, value.timeoutMs].every((wait) => count(wait) && Number(wait ?? 0) <= MAX_SETTLE_MS)
}

function valid(step: ComputerStep): boolean {
  const { method, params } = step
  if (!params || typeof params !== "object" || Array.isArray(params)) return false
  switch (method) {
    case "capabilities":
    case "displays":
      return keys(params)
    case "apps.get":
      return (
        keys(params, "name", "window") &&
        identifier(params.name) &&
        (params.window === undefined || identifier(params.window))
      )
    case "capture":
      return keys(params, "target") && identifier(params.target)
    case "observe":
      return (
        keys(params, "target", "screenshot", "since", "query", "settle") &&
        identifier(params.target) &&
        (params.screenshot === undefined || typeof params.screenshot === "boolean") &&
        count(params.since) &&
        (params.query === undefined || identifier(params.query)) &&
        settle(params.settle)
      )
    case "ax.node":
    case "ax.children":
    case "ax.drill":
      return keys(params, "ref") && identifier(params.ref)
    case "typeText":
      return keys(params, "target", "text") && identifier(params.target) && typeof params.text === "string"
    case "press":
      return keys(params, "target", "chord") && identifier(params.target) && identifier(params.chord)
    case "ax.perform":
      return keys(params, "ref", "action") && identifier(params.ref) && identifier(params.action)
    case "ax.setValue":
      return keys(params, "ref", "value") && identifier(params.ref) && typeof params.value === "string"
    case "click":
      return (
        keys(params, "target", "x", "y", "count", "button") &&
        identifier(params.target) &&
        Number.isFinite(params.x) &&
        Number.isFinite(params.y) &&
        (params.count === undefined || params.count === 1 || params.count === 2) &&
        button(params.button)
      )
    case "scroll":
      return (
        keys(params, "target", "x", "y", "dx", "dy") &&
        identifier(params.target) &&
        [params.x, params.y, params.dx, params.dy].every(Number.isFinite) &&
        (params.dx !== 0 || params.dy !== 0)
      )
    case "drag":
      return (
        keys(params, "target", "from", "to", "button") &&
        identifier(params.target) &&
        point(params.from) &&
        point(params.to) &&
        button(params.button)
      )
    default:
      return false
  }
}

export function prepare(steps: readonly ComputerStep[], readOnly: boolean) {
  if (!Array.isArray(steps)) invalidArguments("Expected steps")
  // Snapshot before the first await. A caller must not be able to change a validated tail.
  const plan = structuredClone(steps)
  for (const step of plan) {
    if (!step || !keys(step, "method", "params") || !valid(step)) invalidArguments("Invalid step")
  }
  const verdict = classifyCallChain(plan)
  if (verdict.kind === "refused") invalidArguments(verdict.reason)
  if (readOnly && verdict.tier === "exec") invalidArguments("Read-only session")
  return plan
}
