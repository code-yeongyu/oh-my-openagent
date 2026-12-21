const ROUTES = ["background", "foreground"] as const
const OUTCOMES = ["delivered", "refused"] as const
const ESCALATIONS = ["none", "foreground_lease"] as const
const LEASE_STATES = ["active", "expired", "refused"] as const
const LEASE_REASONS = ["released", "expired", "refused"] as const

type Route = (typeof ROUTES)[number]
type Outcome = (typeof OUTCOMES)[number]
type Escalation = (typeof ESCALATIONS)[number]
type LeaseState = (typeof LEASE_STATES)[number]
type LeaseReason = (typeof LEASE_REASONS)[number]
type LeaseStart = { kind: "lease_start"; source: "rust-fake-session"; leaseOrdinal: number; atMs: number }
type RouteEvent = { kind: "route"; source: "rust-fake-session"; route: Route; outcome: Outcome; escalation: Escalation; atMs: number; leaseOrdinal?: number }
type LeaseEnd = { kind: "lease_end"; source: "rust-fake-session"; leaseOrdinal: number; state: LeaseState; reason: LeaseReason; atMs: number }
export type T3Evidence = { schema: "omo-computer-session-evidence/1"; sessionOrdinal: number; boundedLifetimeMs: number; events: (LeaseStart | RouteEvent | LeaseEnd)[] }
export type T3Judgement = { readonly ok: true } | { readonly ok: false; readonly problems: readonly string[] }

const isRecord = (value: unknown): value is Record<string, unknown> => typeof value === "object" && value !== null && !Array.isArray(value)
const isInt = (value: unknown): value is number => typeof value === "number" && Number.isInteger(value)
const isOneOf = <T extends string>(value: unknown, choices: readonly T[]): value is T => typeof value === "string" && choices.includes(value as T)
const exactKeys = (value: Record<string, unknown>, keys: readonly string[]) => Object.keys(value).every((key) => keys.includes(key))

export function parseT3Evidence(input: unknown): T3Evidence | undefined {
  if (!isRecord(input) || !exactKeys(input, ["schema", "sessionOrdinal", "boundedLifetimeMs", "events"])) return undefined
  if (input.schema !== "omo-computer-session-evidence/1" || !isInt(input.sessionOrdinal) || input.sessionOrdinal < 1) return undefined
  if (!isInt(input.boundedLifetimeMs) || input.boundedLifetimeMs < 1 || input.boundedLifetimeMs > 120_000) return undefined
  if (!Array.isArray(input.events) || input.events.length > 64) return undefined
  const events: (LeaseStart | RouteEvent | LeaseEnd)[] = []
  for (const raw of input.events) {
    if (!isRecord(raw) || !isOneOf(raw.kind, ["lease_start", "route", "lease_end"] as const) || raw.source !== "rust-fake-session" || !isInt(raw.atMs) || raw.atMs < 0) return undefined
    if (raw.kind === "lease_start") {
      if (!exactKeys(raw, ["kind", "source", "leaseOrdinal", "atMs"])) return undefined
      if (!isInt(raw.leaseOrdinal) || raw.leaseOrdinal < 1) return undefined
      events.push(raw as LeaseStart)
    } else if (raw.kind === "route") {
      const routeKeys = Object.keys(raw)
      if (!routeKeys.every((key) => ["kind", "source", "route", "outcome", "escalation", "atMs", "leaseOrdinal"].includes(key))) return undefined
      if (!isOneOf(raw.route, ROUTES) || !isOneOf(raw.outcome, OUTCOMES) || !isOneOf(raw.escalation, ESCALATIONS)) return undefined
      if (raw.leaseOrdinal !== undefined && (!isInt(raw.leaseOrdinal) || raw.leaseOrdinal < 1)) return undefined
      events.push(raw as RouteEvent)
    } else {
      if (!exactKeys(raw, ["kind", "source", "leaseOrdinal", "state", "reason", "atMs"])) return undefined
      if (!isInt(raw.leaseOrdinal) || raw.leaseOrdinal < 1 || !isOneOf(raw.state, LEASE_STATES) || !isOneOf(raw.reason, LEASE_REASONS)) return undefined
      events.push(raw as LeaseEnd)
    }
  }
  return { schema: "omo-computer-session-evidence/1", sessionOrdinal: input.sessionOrdinal, boundedLifetimeMs: input.boundedLifetimeMs, events }
}

export const t3EvidenceSchema = { safeParse(input: unknown): { success: true; data: T3Evidence } | { success: false } {
  const data = parseT3Evidence(input)
  return data === undefined ? { success: false } : { success: true, data }
} }

/** QA-only judge for Rust fake-session evidence; it never serializes identifiers or payloads. */
export function judgeT3(input: unknown): T3Judgement {
  const evidence = parseT3Evidence(input)
  if (evidence === undefined) return { ok: false, problems: ["schema rejected evidence"] }
  const problems: string[] = []
  const leases = new Map<number, { starts: number; ends: number }>()
  let lastAt = 0
  for (const event of evidence.events) {
    if (event.atMs > evidence.boundedLifetimeMs) problems.push("event exceeded bounded lifetime")
    if (event.atMs < lastAt) problems.push("events are not monotonic")
    lastAt = Math.max(lastAt, event.atMs)
    if (event.kind === "lease_start") {
      const lease = leases.get(event.leaseOrdinal) ?? { starts: 0, ends: 0 }
      lease.starts += 1
      leases.set(event.leaseOrdinal, lease)
      if (lease.starts > 1) problems.push(`lease ${event.leaseOrdinal} started more than once`)
    } else if (event.kind === "route") {
      if (event.leaseOrdinal !== undefined && !leases.has(event.leaseOrdinal)) problems.push("route referenced an unknown lease")
      if (event.escalation === "foreground_lease" && (event.route !== "foreground" || event.outcome !== "delivered")) problems.push("escalation did not produce one delivered foreground route")
      if (event.escalation === "none" && event.leaseOrdinal !== undefined) problems.push("non-escalated route carried a lease ordinal")
    } else {
      const lease = leases.get(event.leaseOrdinal)
      if (lease === undefined) problems.push("lease ended without a matching start")
      else {
        lease.ends += 1
        if (lease.ends > 1) problems.push(`lease ${event.leaseOrdinal} ended more than once`)
      }
      if (event.state === "expired" && event.reason !== "expired") problems.push("expired lease had wrong end reason")
      if (event.state === "refused" && event.reason !== "refused") problems.push("refused lease had wrong end reason")
      if (event.state === "active" && event.reason !== "released") problems.push("active lease had wrong end reason")
    }
  }
  if (evidence.events.length === 0) problems.push("empty Rust evidence")
  for (const lease of leases.values()) {
    if (lease.starts !== 1) problems.push("lease did not have exactly one start")
    if (lease.ends !== 1) problems.push("acquired lease did not have exactly one end")
  }
  return problems.length === 0 ? { ok: true } : { ok: false, problems }
}
