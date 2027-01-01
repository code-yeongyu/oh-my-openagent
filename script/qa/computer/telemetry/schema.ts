// Closed validator for the content-free session telemetry lines written to telemetry.jsonl.
// Mirrors crates/omo-computer-session/src/telemetry/mod.rs and its generated schema.

export const ROUTES = ["ax", "background_window", "background_pid", "foreground_hid"] as const
export const ESCALATIONS = [
  "none",
  "toolkit",
  "user_active_in_target",
  "pointer_hw",
  "provider_self_activates",
  "canvas_gl",
  "qt_core_keyboard",
  "chromium_electron",
  "key_route_unproven",
  "other",
] as const
export const OUTCOMES = ["delivered", "interrupted", "refused"] as const
export const LEASE_END_REASONS = [
  "released",
  "display_release",
  "locked",
  "presence_lost",
  "stopped",
  "escaped",
  "takeover",
  "cancelled",
  "idle",
  "deadline",
  "guard_blind",
] as const

export type Route = (typeof ROUTES)[number]
export type Escalation = (typeof ESCALATIONS)[number]
export type Outcome = (typeof OUTCOMES)[number]
export type LeaseEndReason = (typeof LEASE_END_REASONS)[number]

export type RouteObservation = {
  readonly kind: "route"
  readonly route: Route
  readonly escalation: Escalation
  readonly outcome: Outcome
}

export type LeaseEndObservation = {
  readonly kind: "lease_end"
  readonly reason: LeaseEndReason
}

export type Observation = RouteObservation | LeaseEndObservation

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value)
}

function oneOf<T extends string>(value: unknown, values: readonly T[]): value is T {
  return typeof value === "string" && values.some((entry) => entry === value)
}

function exactKeys(value: Record<string, unknown>, keys: readonly string[]): boolean {
  const own = Object.keys(value)
  return own.length === keys.length && own.every((key) => keys.includes(key))
}

export function parseObservation(value: unknown): Observation | undefined {
  if (!isRecord(value)) return undefined
  if (value.kind === "route") {
    if (!exactKeys(value, ["kind", "route", "escalation", "outcome"])) return undefined
    if (!oneOf(value.route, ROUTES) || !oneOf(value.escalation, ESCALATIONS) || !oneOf(value.outcome, OUTCOMES)) {
      return undefined
    }
    return { kind: "route", route: value.route, escalation: value.escalation, outcome: value.outcome }
  }
  if (value.kind === "lease_end") {
    if (!exactKeys(value, ["kind", "reason"])) return undefined
    if (!oneOf(value.reason, LEASE_END_REASONS)) return undefined
    return { kind: "lease_end", reason: value.reason }
  }
  return undefined
}

export function parseObservationLines(text: string): Observation[] {
  const observations: Observation[] = []
  const lines = text.split("\n").filter((line) => line.trim() !== "")
  for (const [index, line] of lines.entries()) {
    let value: unknown
    try {
      value = JSON.parse(line)
    } catch {
      throw new Error(`telemetry line ${index + 1} is not JSON`)
    }
    const parsed = parseObservation(value)
    if (parsed === undefined) throw new Error(`telemetry line ${index + 1} violates the closed schema: ${line}`)
    observations.push(parsed)
  }
  return observations
}
