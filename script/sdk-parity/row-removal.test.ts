import { describe, expect, test } from "bun:test"
import { candidateDigest, gateReport, renderReport, type GateInput } from "./gate"
import { HEAD, input, rows } from "./gate-fixture"
import { verifyReview } from "./verify-review"

const old = "obsolete.alias"
const target = "retained.name"
const line = (to = target, from = old) => `SDK-Parity-Row-Removed: ${from} -> ${to}`
const template = rows.find((row) => row.id === "threads.rename")
if (!template) throw new Error("missing threads.rename fixture")
const removed = { ...template, id: old, sdk: old }
const retained = { ...template, id: target }
const alternate = { ...template, id: "alternate.name", sdk: "threads.attach", today: "partial" } as const
const gap = { id: old, gap: "obsolete alias", issue: "fixture", slice: "T1b" }
const pending = { ...gap, id: alternate.id }
const invented = { ...retained, sdk: "threads.imaginary" }
const base = { rows: [removed, retained, alternate], unresolved: [gap, pending], tools: [], outcomes: {} }
const head = { ...base, rows: [retained, alternate], unresolved: [pending] }
const given = (overrides: Partial<GateInput> = {}) => input({ base, head, scenarios: [], body: line(), ...overrides })
const verdict = (digest: string) => `Verdict: CLEAR at ${HEAD}\nSDK-Parity-Reviewed: ${digest}`

describe("SDK-Parity-Row-Removed", () => {
  test("binds a retained SDK binding to its removed source in the report and verifier", () => {
    const report = gateReport(given())
    expect(report.failures).toEqual([])
    const mark = `${old}#row-removed=${target}`
    expect(report.digest).toBe(candidateDigest(HEAD, [mark]))
    const output = renderReport(report)
    expect(output).toContain(`count=1 ids=${mark}`)
    expect(verifyReview(output, line(), verdict(report.digest)).decision).toBe("accepted")
    expect(verifyReview(output, line(alternate.id), verdict(report.digest)).decision).toBe("withheld")
    const other = gateReport(given({ body: line(alternate.id) }))
    expect(other.failures).toEqual([])
    expect(other.rowCleared).toEqual([])
    expect(other.digest).not.toBe(report.digest)
  })

  for (const [name, overrides] of [
    ["base gap without a registry row", { base: { ...base, rows: head.rows } }],
    ["resolved source", { base: { ...base, unresolved: [] } }],
    ["source retained in registry", { head: { ...head, rows: base.rows } }],
    ["source retained in manifest", { head: { ...head, unresolved: [gap] } }],
    ["missing replacement", { body: line("missing.member") }],
    ["self replacement", { body: line(old) }],
    ["replacement itself removed", { body: `${line()}\n${line(alternate.id, target)}` }],
    ["cycle", { body: `${line()}\n${line(old, target)}` }],
    ["duplicate source", { body: `${line()}\n${line(alternate.id)}` }],
    ["unparsed tail", { body: `${line()} or another` }],
    ["empty declaration", { body: "SDK-Parity-Row-Removed:" }],
    ["new replacement", { base: { ...base, rows: [removed, alternate] } }],
    ["non-capability replacement", { head: { ...head, rows: [{ ...retained, kind: "retired" }, alternate] } }],
    [
      "non-exported SDK binding",
      {
        base: { ...base, rows: [removed, invented, alternate] },
        head: { ...head, rows: [invented, alternate] },
      },
    ],
    ["rebound SDK name", { head: { ...head, rows: [{ ...retained, sdk: alternate.sdk }, alternate] } }],
  ] satisfies [string, Partial<GateInput>][]) {
    test(`refuses ${name} under the removal marker`, () => {
      expect(gateReport(given(overrides)).failures).toContainEqual(expect.stringMatching(/^SDK-Parity-Row-Removed/))
    })
  }

  test("a removed row still needs its security slice", () => {
    const report = gateReport(given({ base: { ...base, unresolved: [{ ...gap, clearedOnlyBy: "T1b" }] } }))
    expect(report.failures).toEqual([expect.stringContaining("only slice T1b")])
  })

  test("naming a pending replacement does not exempt its descriptor", () => {
    const result = gateReport(
      given({
        body: line(alternate.id),
        head: { ...head, rows: [retained, { ...alternate, input: { ...alternate.input, required: ["newField"] } }] },
      }),
    )
    expect(result.failures).toEqual([expect.stringContaining(`${alternate.id}: its descriptor changed`)])
    expect(result.rowCleared).toEqual([])
  })

  test("a removal appended after an empty report cannot reuse it", () => {
    expect(verifyReview(renderReport(gateReport(input())), line(), "").decision).toBe("withheld")
  })
})
