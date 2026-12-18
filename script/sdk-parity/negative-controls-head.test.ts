import { beforeAll, describe, expect, test } from "bun:test"
import { type Baseline, baselineProblems, PIN_PATH } from "./baseline"
import { conformanceProblems, type EffectEvidence } from "./conformance"
import { builtRows, CONTEXT, headNamespaces, namespaceEvidence, open, pair } from "./conformance-fixture"
import { runEffectScenarios } from "./conformance-run"
import { filledRows, original, rows, text, unresolved } from "./gate-fixture"

describe("real SDK head evidence and the first closure", () => {
  const head: EffectEvidence[] = []
  // Each namespace's real drivers prepare one part of the shared fixture under the normal hook deadline.
  for (const namespace of headNamespaces) {
    beforeAll(async () => {
      const start = performance.now()
      const records = await namespaceEvidence(namespace)
      head.push(...records)
      if (process.env["CI"])
        console.log(
          `SDK evidence: ${namespace}, ${records.length} records, ${Math.round(performance.now() - start)} ms`,
        )
    })
  }
  test("#given the first correct closure of a gap with evidence matching every scenario #then the baseline admits it (positive control)", async () => {
    const evidence = await runEffectScenarios(builtRows, pair)
    expect(evidence.map((record) => [record.target, record.observed])).toEqual([
      ["this_device", [{ port: "host", op: "listSessions", args: { allScope: false, limit: 50 } }]],
      ["this_device", [{ port: "host", op: "listSessions", args: { allScope: true, limit: 50 } }]],
      ["other_device", [{ port: "host", op: "listSessions", args: { allScope: false, limit: 50 } }]],
    ])
    const cleared = { ...unresolved, entries: unresolved.entries.filter((entry) => entry.id !== "threads.locate") }
    const state = {
      rows: builtRows,
      originalText: original,
      pinText: text(PIN_PATH),
      unresolved: cleared,
      evidence: [...head.filter((record) => record.row !== "threads.locate"), ...evidence],
      context: CONTEXT,
      atBase: { originalText: original, pinText: text(PIN_PATH), unresolved },
    }
    expect(baselineProblems(state)).toEqual([])
    expect(conformanceProblems(builtRows, open, state.evidence, CONTEXT)).toEqual([])
  })

  test("#given the initializing pull request (the base has no record) #then the original, its pin and the manifest are admitted together", () => {
    const initial = JSON.parse(original) as Baseline
    const listed = new Set(initial.entries.map((entry) => entry.id))
    const state = {
      rows,
      originalText: original,
      pinText: text(PIN_PATH),
      unresolved: initial,
      evidence: head.filter((record) => !listed.has(record.row)),
      context: CONTEXT,
      atBase: { originalText: undefined, pinText: undefined, unresolved: undefined },
    }
    expect(baselineProblems(state)).toEqual([])
  })

  const builtAtHead = filledRows.filter((row) => !open.has(row.id))
  test("#given the built rows with no run record at the head #then each of their scenarios is named", () => {
    const problems = conformanceProblems(filledRows, open, [], CONTEXT)
    for (const row of builtAtHead)
      for (const id of row.scenarios.effect)
        expect(problems).toContain(`row ${row.id}: scenario ${id} has no run record at the head`)
    expect(builtAtHead.length).toBeGreaterThan(0)
  })

  test("#given a built row whose effect scenario observed nothing, or a pure one that touched a port #then the row has no passing effect scenario", () => {
    const pure = new Set(filledRows.filter((row) => row.pure === true).map((row) => row.id))
    const broken = head.map((record) =>
      record.kind !== "effect"
        ? record
        : { ...record, observed: pure.has(record.row) ? [{ port: "credentialStore", op: "read", args: {} }] : [] },
    )
    const problems = conformanceProblems(filledRows, open, broken, CONTEXT)
    for (const row of builtAtHead) expect(problems).toContain(`row ${row.id} has no passing effect scenario`)
    expect(pure.size).toBeGreaterThan(0)
    expect(conformanceProblems(filledRows, open, head, CONTEXT)).toEqual([])
  })
})
