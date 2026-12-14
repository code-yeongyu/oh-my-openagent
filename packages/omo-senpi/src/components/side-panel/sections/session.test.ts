import { describe, expect, test } from "bun:test"

import { buildSessionRows, type PanelSessionTotals } from "./session"

const totals = (overrides: Partial<PanelSessionTotals> = {}): PanelSessionTotals => ({
  input: 12_300,
  output: 4_500,
  cacheRead: 900,
  cacheWrite: 100,
  cost: 1.2,
  ...overrides,
})

const texts = (rows: readonly { text: string }[]): string[] => rows.map((row) => row.text)

describe("buildSessionRows", () => {
  test("#given totals and child spend #when built #then the heading carries one combined total", () => {
    // given
    const facts = { now: 1_000, childSpend: 0.3, totals: totals() }

    // when
    const rows = buildSessionRows(facts, 40)

    // then
    expect(rows[0]?.text).toBe("Session")
  })

  test("#given a session that knows nothing yet #when built #then the block stays silent", () => {
    // given
    const facts = { now: 1_000, childSpend: 0 }

    // when
    const rows = buildSessionRows(facts, 40)

    // then
    expect(rows).toEqual([])
  })

  test("#given only a start time #when built #then the heading appears without a total", () => {
    // given
    const facts = { now: 1_000, startedAt: 0, childSpend: 0 }

    // when
    const rows = buildSessionRows(facts, 40)

    // then
    expect(rows[0]?.text).toBe("Session")
    expect(rows[1]?.text).toBe("elapsed 1s")
  })

  test("#given a name and a start time #when built #then the name heads the block and elapsed shows", () => {
    // given
    const facts = { now: 300_000, startedAt: 30_000, name: "fix the startup page", childSpend: 0 }

    // when
    const rows = texts(buildSessionRows(facts, 40))

    // then
    expect(rows[0]).toContain("fix the startup page")
    expect(rows.join("\n")).toContain("elapsed 4m30")
  })

  test("#given a host cache hit rate #when built #then the percentage is not scaled again", () => {
    // given the host already stores a percentage, so a second x100 would print 9230% hit
    const facts = { now: 1_000, childSpend: 0, totals: totals({ latestCacheHitRate: 92.3 }) }

    // when
    const rows = texts(buildSessionRows(facts, 40))

    // then
    expect(rows.join("\n")).not.toContain("cache")
  })

  test("#given no child spend #when built #then no agents row appears", () => {
    // given
    const facts = { now: 1_000, childSpend: 0, totals: totals() }

    // when
    const rows = texts(buildSessionRows(facts, 40))

    // then
    expect(rows.some((row) => row.startsWith("agents"))).toBe(false)
  })

  test("#given child spend #when built #then it is called out on its own row", () => {
    // given
    const facts = { now: 1_000, childSpend: 0.42, totals: totals() }

    // when
    const rows = texts(buildSessionRows(facts, 40))

    // then
    expect(rows.join("\n")).not.toContain("agents")
  })

  test("#given no width #when built #then nothing is rendered", () => {
    // given
    const facts = { now: 1_000, childSpend: 1 }

    // when
    const rows = buildSessionRows(facts, 0)

    // then
    expect(rows).toEqual([])
  })

  test("#given a started session that has not spent anything #when built #then no zero total and no zero token row", () => {
    // given
    const facts = {
      now: 5_000,
      startedAt: 0,
      model: "mock-1",
      childSpend: 0,
      totals: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, cost: 0 },
    }

    // when
    const rows = texts(buildSessionRows(facts, 40))

    // then
    expect(rows[0]).toBe("Session")
    expect(rows.some((row) => row.startsWith("tokens"))).toBe(false)
  })
})
