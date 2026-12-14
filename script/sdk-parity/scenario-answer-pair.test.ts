import { expect, test } from "bun:test"
import { declaredAnswerPair } from "./scenario-answer-pair"
import type { TableScenario } from "./scenario-table"
import { conformanceProblems } from "./conformance"
import { allRows, loadDomainFiles } from "./registry"
const sample: TableScenario = {
  id: "threads.list/control",
  row: "threads.list",
  kind: "effect",
  input: {},
  expect: [{ port: "host", op: "list_sessions" }],
  answer: { kind: "ok", threads: { length: 2 } },
}
const limited = {
  ...sample,
  id: "threads.list/limited",
  input: { limit: 1 },
  answer: { kind: "ok", threads: { length: 1 } },
}
test("the same host call can produce different declared read windows only under the same fixture", () => {
  expect(declaredAnswerPair(sample, limited)).toBe(true)
  for (const other of [
    { ...limited, answer: undefined },
    { ...limited, answer: sample.answer },
    { ...limited, given: [{ port: "host", state: { other: true } }] },
    { ...limited, before: [{ row: "threads.list", input: {} }] },
    { ...limited, callbacks: { x: [] } },
    { ...limited, expect: [{ ...sample.expect[0], result: { rows: 1 } }] },
  ])
    expect(declaredAnswerPair(sample, other)).toBe(false)
})
test("a declared read pair is not head evidence: actual mismatch or an unstable rerun fails", () => {
  const row = allRows(loadDomainFiles()).find((r) => r.id === sample.row)
  if (!row) throw new Error("missing thread list fixture")
  const records = [sample, limited].map((s) => ({
    scenario: s.id,
    row: s.row,
    kind: s.kind,
    input: s.input,
    member: s.row,
    given: [],
    expect: s.expect,
    observed: [{ port: "host", op: "list_sessions", args: {} }],
    answer: s.answer,
    answered: s.answer,
  }))
  for (const bad of [
    { ...records[1], answered: { kind: "ok", threads: [] } },
    { ...records[1], unstableAnswer: true },
  ])
    expect(
      conformanceProblems(
        [{ ...row, scenarios: { effect: [sample.id, limited.id], refusal: [] } }],
        new Set(),
        [records[0], bad],
        { effects: { host: [] } },
      ).join(" "),
    ).toContain(limited.id)
})
