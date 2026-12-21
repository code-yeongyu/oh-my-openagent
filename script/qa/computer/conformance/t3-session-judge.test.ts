import { describe, expect, test } from "bun:test"
import { judgeT3, t3EvidenceSchema } from "./t3-session-judge.ts"

const route = (overrides: Record<string, unknown> = {}) => ({
  kind: "route", source: "rust-fake-session", route: "background", outcome: "delivered", escalation: "none", atMs: 10,
  ...overrides,
})
const start = (overrides: Record<string, unknown> = {}) => ({
  kind: "lease_start", source: "rust-fake-session", leaseOrdinal: 1, atMs: 5,
  ...overrides,
})
const end = (overrides: Record<string, unknown> = {}) => ({
  kind: "lease_end", source: "rust-fake-session", leaseOrdinal: 1, state: "active", reason: "released", atMs: 20,
  ...overrides,
})
const evidence = (events: unknown[] = [start(), route({ leaseOrdinal: 1 }), end()]) => ({ schema: "omo-computer-session-evidence/1", sessionOrdinal: 1, boundedLifetimeMs: 1000, events })

describe("T3 private row-22 session judge", () => {
  test("accepts Rust fake route, escalation, and one end for active, expired, and refused leases", () => {
    expect(judgeT3(evidence([
      start(), route(), route({ route: "foreground", outcome: "delivered", escalation: "foreground_lease", leaseOrdinal: 1, atMs: 12 }),
      end(), start({ leaseOrdinal: 2, atMs: 25 }), end({ leaseOrdinal: 2, state: "expired", reason: "expired", atMs: 30 }), start({ leaseOrdinal: 3, atMs: 35 }), end({ leaseOrdinal: 3, state: "refused", reason: "refused", atMs: 40 }),
    ]))).toEqual({ ok: true })
  })
  test("rejects a missing matching end, unknown ordinal, and end before start", () => {
    expect(judgeT3(evidence([start(), route({ leaseOrdinal: 1 })])).ok).toBe(false)
    expect(judgeT3(evidence([end({ leaseOrdinal: 9 })])).ok).toBe(false)
    expect(judgeT3(evidence([end({ leaseOrdinal: 1, atMs: 2 }), start({ atMs: 3 })])).ok).toBe(false)
  })
  test("does not fabricate lifecycle for a refusal with no acquired lease", () => {
    expect(judgeT3(evidence([{ ...route(), outcome: "refused" }]))).toEqual({ ok: true })
  })
  test("rejects a duplicate terminal end", () => {
    const result = judgeT3(evidence([start(), route({ leaseOrdinal: 1 }), end(), end({ atMs: 21 })]))
    expect(result.ok).toBe(false)
    if (!result.ok) expect(result.problems.join(" ")).toContain("ended more than once")
  })
  test("rejects mismatched expired/refused end reasons", () => {
    expect(judgeT3(evidence([start(), route({ leaseOrdinal: 1 }), end({ state: "expired", reason: "released" })])).ok).toBe(false)
    expect(judgeT3(evidence([start(), route({ leaseOrdinal: 1 }), end({ state: "refused", reason: "released" })])).ok).toBe(false)
  })
  test("requires escalation to be a delivered foreground route", () => {
    expect(judgeT3(evidence([start(), route({ escalation: "foreground_lease", leaseOrdinal: 1 })])).ok).toBe(false)
  })
  test("rejects arbitrary strings and unknown fields at the closed schema boundary", () => {
    expect(t3EvidenceSchema.safeParse(evidence([route({ route: "window-title" })])).success).toBe(false)
    expect(t3EvidenceSchema.safeParse({ ...evidence(), extra: "nope" }).success).toBe(false)
    expect(t3EvidenceSchema.safeParse(evidence([route({ payload: "secret" })])).success).toBe(false)
  })
  test("rejects unbounded evidence and events beyond the bounded lifetime", () => {
    expect(t3EvidenceSchema.safeParse({ ...evidence(), events: Array.from({ length: 65 }, () => route()) }).success).toBe(false)
    expect(judgeT3(evidence([route({ atMs: 1001 })])).ok).toBe(false)
  })
})
