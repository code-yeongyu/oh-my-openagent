import { describe, expect, test } from "bun:test"
import { type Baseline, baselineProblems, PIN_PATH, sha256 } from "./baseline"
import type { EffectEvidence } from "./conformance"
import { candidateDigest, type GateInput, gateReport, renderReport } from "./gate"
import { HEAD, input, liveGolden, original, rows, text, beforeThreadReads as unresolved } from "./gate-fixture"
import { presentationInput, train12 } from "./presentation-fixture"
import type { Row } from "./schema"
import { SCENARIOS } from "./scenarios"
import { readDeclaredVersions } from "./version-mask"
import { verifyReview } from "./verify-review"

// Negative controls of design 7.6 for the baseline, the changed-capability gate (with the two tiers of amendment 2),
// the goldens and the conformance rule: each one breaks one thing and expects a message naming what to fix.

describe("negative controls: the changed-capability gate (7.6)", () => {
  test("#given a parser that answers differently with its descriptor untouched #then the capability fails", () => {
    const report = gateReport(input({ head: { ...input().head, outcomes: { s1: { exit: 0 } } } }))
    expect(report.failures).toEqual([
      "threads.send: scenario s1 answers differently on the merge base and the head; this pull request changes what it does without the SDK call threads.send",
    ])
  })

  test("#given a changed descriptor under an unresolved entry #then it fails, naming the SDK call to add", () => {
    const edited = rows.map((row): Row => (row.id === "threads.send" ? { ...row, slices: [...row.slices, "T2"] } : row))
    expect(gateReport(input({ head: { ...input().head, rows: edited } })).failures).toEqual([
      "threads.send: its descriptor changed under an unresolved gap; add the SDK call threads.send and its scenarios in this pull request",
    ])
  })

  test("#given a tool schema that changed under an unresolved entry #then it fails", () => {
    const tool = (maxLength: number) => [
      { name: "thread_send", parameters: { properties: { message: { type: "string", maxLength } } } },
    ]
    const report = gateReport(
      input({ base: { ...input().base, tools: tool(10) }, head: { ...input().head, tools: tool(20) } }),
    )
    expect(report.failures).toContainEqual(
      expect.stringContaining("threads.send: tool thread_send changed its input schema"),
    )
  })

  test("#given a core-only change under an unresolved entry, every descriptor, schema and outcome equal #then it is printed as a candidate with its digest, not failed", () => {
    const report = gateReport(input({ changedFiles: ["packages/omo-native/bin/lib/thread.js"] }))
    expect(report.failures).toEqual([])
    expect(report.candidates).toEqual(["threads.send"])
    const output = renderReport(report)
    expect(output).toContain(
      `SDK-Parity-Candidates: head=${HEAD} digest=${candidateDigest(HEAD, ["threads.send"])} count=1 ids=threads.send`,
    )
    expect(output).toContain("MISSING: the body needs the line `SDK-Parity-Unchanged: yes`")
    expect(
      gateReport(
        input({ changedFiles: ["packages/omo-native/bin/lib/thread.js"], body: "SDK-Parity-Unchanged: yes\n" }),
      ).unchangedLine,
    ).toBe(true)
  })

  test("#given a security-gated entry cleared without its slice line #then it fails, naming the slice", () => {
    const head = {
      ...input().head,
      unresolved: unresolved.entries.filter((entry) => entry.id !== "engine.trust.ensure"),
    }
    expect(gateReport(input({ head, body: "SDK-Parity-Row-Cleared: engine.trust.ensure\n" })).failures).toEqual([
      'engine.trust.ensure: only slice C1a clears this gap; name it with an "SDK-Parity-Slice: C1a" line or keep the entry',
    ])
    expect(
      gateReport(input({ head, body: "SDK-Parity-Slice: C1a\nSDK-Parity-Row-Cleared: engine.trust.ensure\n" }))
        .failures,
    ).toEqual([])
  })

  // Every row a pull request clears is named, whatever its scenarios show (gate owner's final ruling): the clearing
  // evidence never compares the row with the base. The report lists per row what was compared, as information.
  test("#given a row that leaves unresolved.json #then without the line it fails; with it it passes and the report says what was compared", () => {
    const head = { ...input().head, unresolved: unresolved.entries.filter((entry) => entry.id !== "threads.send") }
    expect(gateReport(input({ head })).failures).toEqual([
      "threads.send leaves unresolved.json in this pull request; name it on an SDK-Parity-Row-Cleared line",
    ])
    const equal = gateReport(input({ head, body: "SDK-Parity-Row-Cleared: threads.send" }))
    expect(equal.failures).toEqual([])
    expect(renderReport(equal)).toContain("CLEARED ROWS: threads.send (1 compared, none differs)")
    const moved = gateReport(
      input({
        base: { ...input().base, outcomes: { s1: { result: { kind: "ok", value: 1 } } } },
        head: { ...head, outcomes: { s1: { result: { kind: "ok", value: 2 } } } },
        body: "SDK-Parity-Row-Cleared: threads.send",
      }),
    )
    expect(moved.failures).toEqual([])
    expect(renderReport(moved)).toContain("CLEARED ROWS: threads.send (outcomes differ: s1)")
  })

  test("#given a row named that was not unresolved at the merge base, or a row that vanishes with its entry #then each fails", () => {
    const resolvedRow = rows.find((row) => !unresolved.entries.some((entry) => entry.id === row.id))?.id ?? ""
    expect(gateReport(input({ body: `SDK-Parity-Row-Cleared: ${resolvedRow}` })).failures).toEqual([
      `SDK-Parity-Row-Cleared names ${resolvedRow}, which was not unresolved at the merge base; nothing is cleared here`,
    ])
    const vanished = {
      ...input().head,
      rows: input().head.rows.filter((row) => row.id !== "threads.locate"),
      unresolved: unresolved.entries.filter((entry) => entry.id !== "threads.locate"),
    }
    expect(gateReport(input({ head: vanished })).failures).toContain(
      "threads.locate leaves unresolved.json and the registry together; a row may not vanish",
    )
  })

  test("#given a row new in this pull request and resolved at once #then it states itself on the line", () => {
    const born = { ...rows[0], id: "account.born" } as Row
    const head = { ...input().head, rows: [...input().head.rows, born] }
    expect(gateReport(input({ head })).failures).toEqual([
      "account.born is a new row resolved in this pull request; name it on an SDK-Parity-Row-Cleared line",
    ])
    const named = gateReport(input({ head, body: "SDK-Parity-Row-Cleared: account.born" }))
    expect(named.failures).toEqual([])
    expect(renderReport(named)).toContain("CLEARED ROWS: account.born (new row; 0 compared, none differs)")
  })

  test("#given a base whose registry reads and whose unresolved list does not #then the check fails instead of running open", () => {
    const head = { ...input().head, unresolved: unresolved.entries.filter((entry) => entry.id !== "threads.locate") }
    expect(gateReport(input({ base: { ...input().base, unresolved: undefined }, head })).failures).toContain(
      "the merge base's unresolved.json could not be read while its registry was; the row rules cannot run",
    )
  })

  test("#given a row that leaves the registry while its unresolved entry stays #then it fails", () => {
    const head = { ...input().head, rows: input().head.rows.filter((row) => row.id !== "threads.locate") }
    expect(gateReport(input({ head })).failures).toContain(
      "threads.locate is in unresolved.json but is not a registry row",
    )
  })

  // A row resolved at the base and unresolved at the head is the baseline check's: 'restores <id>, which the merge base had
  // cleared' (negative-controls-gate.test.ts, the restored-entry case; base-probe.test.ts).

  // The author's Unchanged line covers every tier that is not a candidate, a declared scenario or a cleared row: one case
  // per such tier, the same assertion each (security review of the merge of #15208).
  const versionMasked = (): GateInput => {
    const id = "native-version"
    const declared = readDeclaredVersions(".")
    if (declared === undefined) throw new Error("the repository has no native package manifest")
    const before = liveGolden(id, declared)
    const after = { ...before, stdout: `${before["stdout"]}`.split(declared.engine).join("2099.1.2") }
    return input({
      scenarios: SCENARIOS.filter((scenario) => scenario.id === id),
      base: { ...input().base, outcomes: { [id]: before } },
      head: { ...input().head, outcomes: { [id]: after } },
      versions: { base: declared, head: { ...declared, engine: "2099.1.2" } },
    })
  }
  const liveSchema = (): GateInput => {
    const built = rows.find((row) => !unresolved.entries.some((entry) => entry.id === row.id)) as Row
    const widened = { ...built, input: { ...built.input, required: [...built.input.required, "widened"] } } as Row
    return input({
      head: { ...input().head, rows: input().head.rows.map((row) => (row.id === built.id ? widened : row)) },
    })
  }
  const TIERS: readonly (readonly [
    string,
    () => GateInput,
    (report: ReturnType<typeof gateReport>) => readonly string[],
  ])[] = [
    ["a live-schema id", liveSchema, (report) => report.liveSchema],
    ["a presentation row", () => presentationInput(train12), (report) => report.presentationRows],
    ["a version-masked id", versionMasked, (report) => report.versionMasked],
  ]
  for (const [name, given, printed] of TIERS)
    test(`#given Unchanged beside a cleared row and ${name}, no candidate #then the gate passes and the review tool accepts`, () => {
      const plain = given()
      const gate = {
        ...plain,
        head: { ...plain.head, unresolved: plain.head.unresolved.filter((entry) => entry.id !== "threads.locate") },
        body: "SDK-Parity-Unchanged: yes\nSDK-Parity-Row-Cleared: threads.locate\n",
      }
      const report = gateReport(gate)
      expect(printed(report)).not.toEqual([])
      expect(report.candidates).toEqual([])
      expect(report.failures).toEqual([])
      const verdict = `Verdict: CLEAR at ${HEAD}\nSDK-Parity-Reviewed: ${report.digest}\n`
      expect(verifyReview(renderReport(report), gate.body, verdict).decision).toBe("accepted")
    })

  test("#given a scenario id carrying '#' #then the gate fails it", () => {
    const report = gateReport(
      input({ scenarios: [...input().scenarios, { ...input().scenarios[0], id: "s1#row-cleared" } as never] }),
    )
    expect(report.failures).toContain("s1#row-cleared: an id may not carry '#', which separates the printed marks")
  })

  test("#given Unchanged beside cleared rows and nothing else printed #then the gate fails it, as the review tool withholds it", () => {
    const head = { ...input().head, unresolved: unresolved.entries.filter((entry) => entry.id !== "threads.locate") }
    expect(
      gateReport(input({ head, body: "SDK-Parity-Unchanged: yes\nSDK-Parity-Row-Cleared: threads.locate" })).failures,
    ).toEqual(["SDK-Parity-Unchanged: yes covers no candidate: the printed ids are cleared rows or gate changes"])
  })

  // One grammar for both markers (#15208's rules): an empty line, an unknown id and a duplicate each fail, case-folded.
  test("#given an empty, a duplicated or an unknown SDK-Parity-Row-Cleared id #then each is a failure, never skipped", () => {
    const head = { ...input().head, unresolved: unresolved.entries.filter((entry) => entry.id !== "threads.locate") }
    expect(
      gateReport(input({ head, body: "SDK-Parity-Row-Cleared:\nsdk-parity-row-cleared: threads.locate" })).failures,
    ).toEqual(["SDK-Parity-Row-Cleared: a line names no row"])
    expect(gateReport(input({ head, body: "SDK-Parity-Row-Cleared: threads.locate threads.locate" })).failures).toEqual(
      ["SDK-Parity-Row-Cleared names threads.locate twice"],
    )
  })
})

describe("negative controls: the baseline (7.6)", () => {
  const atBase = { originalText: original, pinText: text(PIN_PATH), unresolved }
  const state = (manifest: Baseline, originalText = original, pinText = text(PIN_PATH)) => ({
    rows,
    originalText,
    pinText,
    unresolved: manifest,
    evidence: [] as readonly EffectEvidence[],
    context: { effects: {} },
    atBase,
  })

  test("#given a row that names an effect scenario with no run record at the head #then it is not built and keeps its gap", () => {
    const named = rows.map((row): Row =>
      row.id === "threads.locate"
        ? { ...row, today: "yes", scenarios: { effect: ["locate-by-id"], refusal: [] } }
        : row,
    )
    const cleared = { ...unresolved, entries: unresolved.entries.filter((entry) => entry.id !== "threads.locate") }
    const problems = baselineProblems({
      ...state(cleared),
      rows: named,
      atBase: { ...atBase, unresolved },
      evidence: [] as readonly EffectEvidence[],
      context: { effects: {} },
    })
    expect(problems).toContainEqual(
      expect.stringContaining("row threads.locate is not built and has no script/sdk-parity/unresolved.json entry"),
    )
  })

  test("#given an entry the original lacks #then it is refused, naming the call to build", () => {
    const added = {
      ...unresolved,
      entries: [...unresolved.entries, { id: "threads.teleport", gap: "x", slice: "T1b", issue: "new" }],
    }
    expect(baselineProblems(state(added))).toContainEqual(
      expect.stringContaining("lists threads.teleport, which script/sdk-parity/baseline.original.json lacks"),
    )
  })

  test("#given an entry the merge base had cleared #then restoring it is refused", () => {
    const cleared = { ...unresolved, entries: unresolved.entries.filter((entry) => entry.id !== "threads.get") }
    const restored = baselineProblems({ ...state(unresolved), atBase: { ...atBase, unresolved: cleared } })
    expect(restored).toContainEqual(expect.stringContaining("restores threads.get, which the merge base had cleared"))
  })

  test("#given the original and its pin edited together #then the pin read from the merge base refuses both", () => {
    const edited = original.replace('"no SDK call"', '"no call"')
    const problems = baselineProblems(state(unresolved, edited, `${sha256(edited)}\n`))
    expect(problems).toContainEqual(expect.stringContaining("is written once and never changes"))
    expect(problems).toContainEqual(expect.stringContaining("does not match the pin read from the merge base"))
  })
})

describe("the descriptor and its contract annotation (design 7.4 amendment 5, review 6061624223 H2)", () => {
  const typed = (change: (row: Row) => Row = (row) => row) =>
    rows.map((row): Row => {
      if (row.id !== "threads.read") return row
      const properties = Object.fromEntries(
        Object.entries(row.input.properties).map(([name, schema]) => [
          name,
          { ...schema, type: name === "limit" ? "integer" : "string" },
        ]),
      )
      return change({ ...row, input: { ...row.input, properties } })
    })
  // This control specifically exercises an unresolved row; whether the real read row has shipped is unrelated.
  const pending = [...unresolved.entries, { id: "threads.read", gap: "fixture", slice: "fixture", issue: "fixture" }]
  const report = (head: readonly Row[]) =>
    gateReport(
      input({
        base: { ...input().base, unresolved: pending },
        head: { ...input().head, rows: head, unresolved: pending },
      }),
    )

  test("#given existing fields typed and nothing else (a P1a transition) #then it is a candidate, not a failure", () => {
    const result = report(typed())
    expect(result.failures).toEqual([])
    expect(result.candidates).toEqual(["threads.read"])
  })

  test("#given the same plus one field added #then it fails", () => {
    const result = report(
      typed((row) => ({
        ...row,
        input: { ...row.input, properties: { ...row.input.properties, since: { type: "string" } } },
      })),
    )
    expect(result.failures).toEqual([
      "threads.read: its descriptor changed under an unresolved gap; add the SDK call threads.read and its scenarios in this pull request",
    ])
  })

  test("#given the same plus required flipped on a field #then it fails", () => {
    const result = report(
      typed((row) => ({ ...row, input: { ...row.input, required: [...row.input.required, "limit"] } })),
    )
    expect(result.failures).toContainEqual(
      expect.stringContaining("threads.read: its descriptor changed under an unresolved gap"),
    )
  })

  test("#given the same plus a flag target changed #then it fails", () => {
    const result = report(
      typed((row) => ({
        ...row,
        cli: row.cli.map((entry) =>
          entry.route.join(" ") === "thread read"
            ? { ...entry, flags: { ...entry.flags, "--limit": "max_bytes" } }
            : entry,
        ),
      })),
    )
    expect(result.failures).toContainEqual(
      expect.stringContaining("threads.read: its descriptor changed under an unresolved gap"),
    )
  })
})

describe("a built call's nested schema change (design 7.4 amendments 5 and 7, review 6061874518)", () => {
  // The check is two-way: a newly accepted input changes behaviour as much as a newly refused one.
  const strict = { type: "string", minLength: 1 }
  const withThread = (schema: object): Row[] =>
    rows.map((row): Row =>
      row.id === "threads.locate"
        ? { ...row, input: { ...row.input, properties: { ...row.input.properties, thread: schema } } }
        : row,
    )
  const built = unresolved.entries.filter((entry) => entry.id !== "threads.locate")
  for (const [direction, base, head] of [
    ["narrowing", withThread({}), withThread(strict)],
    ["widening", withThread(strict), withThread({})],
  ] as const)
    test(`#given a built row whose nested input shape changed by ${direction} with equal outcomes #then it is marked for the live-schema check and the verifier withholds without a review`, () => {
      const report = gateReport(
        input({
          base: { ...input().base, rows: base, unresolved: built },
          head: { ...input().head, rows: head, unresolved: built },
        }),
      )
      expect(report.failures).toEqual([])
      expect(report.liveSchema).toEqual(["threads.locate"])
      const output = renderReport(report)
      expect(output).toContain("LIVE SCHEMA CHECK: threads.locate")
      expect(output).toContain("count=1 ids=threads.locate#live-schema")
      expect(verifyReview(output, "SDK-Parity-Unchanged: yes\n", "").decision).toBe("withheld")
    })

  // SDK-Parity-Row-Cleared (design lane ruling; renamed by the gate's owner when dev's scenario form took SDK-Parity-Changed): a declared row change must have left unresolved.json; the digest covers it.
  test("#given an SDK-Parity-Row-Cleared line #then a row still unresolved fails, a cleared row passes into the digest, and an unknown id fails", () => {
    const cleared = unresolved.entries.filter((entry) => entry.id !== "threads.locate")
    const stillOpen = gateReport(input({ body: "SDK-Parity-Row-Cleared: threads.locate" }))
    expect(stillOpen.failures).toContain(
      "SDK-Parity-Row-Cleared names threads.locate, which is still in unresolved.json; a cleared row leaves it with its run evidence",
    )
    const declared = gateReport(
      input({ body: "SDK-Parity-Row-Cleared: threads.locate", head: { ...input().head, unresolved: cleared } }),
    )
    expect(declared.failures.filter((failure) => failure.startsWith("SDK-Parity-Row-Cleared"))).toEqual([])
    expect(declared.rowCleared).toEqual(["threads.locate"])
    const silent = gateReport(input({ head: { ...input().head, unresolved: cleared } }))
    expect(declared.digest).not.toBe(silent.digest)
    // Equal outcomes on both trees (the fixture's s1): the declared id still reaches the digest the reviewer signs.
    expect(declared.digest).toBe(candidateDigest(HEAD, [...declared.candidates, "threads.locate#row-cleared"]))
    // The two lines speak about disjoint sets (candidates are unresolved rows; a declared id has left that record), so a
    // body may need both: no failure, and the digest covers the candidates and the declared id.
    const withCandidate = gateReport(
      input({
        body: "SDK-Parity-Unchanged: yes\nSDK-Parity-Row-Cleared: threads.locate",
        head: { ...input().head, unresolved: cleared },
        changedFiles: ["packages/omo-native/bin/lib/thread.js"],
      }),
    )
    expect(withCandidate.candidates).toEqual(["threads.send"])
    expect(withCandidate.failures).toEqual([])
    expect(withCandidate.digest).toBe(candidateDigest(HEAD, ["threads.send", "threads.locate#row-cleared"]))
    expect(renderReport(withCandidate)).toContain("CLEARED ROWS: threads.locate (")
    expect(gateReport(input({ body: "SDK-Parity-Row-Cleared: threads.teleport" })).failures).toContain(
      "SDK-Parity-Row-Cleared names threads.teleport, which is not a registry row",
    )
  })

  // The two declarations never stand for each other (gate owner's ruling): a row id on the scenario marker is no scenario
  // declaration, a scenario id on the row marker is no registry row, and the row marker is not read by the scenario parser.
  test("#given a row id on SDK-Parity-Changed or a scenario id on SDK-Parity-Row-Cleared #then each is refused under its own marker", () => {
    const cleared = unresolved.entries.filter((entry) => entry.id !== "threads.locate")
    const rowOnScenarioMarker = gateReport(
      input({ body: "SDK-Parity-Changed: threads.locate", head: { ...input().head, unresolved: cleared } }),
    )
    expect(rowOnScenarioMarker.rowCleared).toEqual([])
    expect(rowOnScenarioMarker.failures.some((failure) => failure.startsWith("SDK-Parity-Changed:"))).toBe(true)
    const scenarioOnRowMarker = gateReport(input({ body: "SDK-Parity-Row-Cleared: s1" }))
    expect(scenarioOnRowMarker.failures).toContain("SDK-Parity-Row-Cleared names s1, which is not a registry row")
    expect(scenarioOnRowMarker.changed).toEqual([])
  })
})

// Both declarations in one body (gate owner's ruling): a scenario of an unresolved capability on SDK-Parity-Changed and a
// row that left unresolved.json on SDK-Parity-Row-Cleared are different things, so both stand and both enter the digest;
// one capability cannot be under both, since one requires it unresolved and the other resolved.
describe("negative controls: the two declaration markers together", () => {
  const ok = (value: unknown) => ({ result: { kind: "ok", value } }) as const
  const head = (entries: typeof unresolved.entries) => ({
    ...input().head,
    outcomes: { s1: ok(2) },
    unresolved: entries,
  })
  const base = { ...input().base, outcomes: { s1: ok(1) } }

  test("#given a declared scenario of threads.send and a declared row threads.locate #then no failure and the digest binds both", () => {
    const report = gateReport(
      input({
        base,
        head: head(unresolved.entries.filter((entry) => entry.id !== "threads.locate")),
        body: "SDK-Parity-Changed: s1 answer\nSDK-Parity-Row-Cleared: threads.locate\n",
      }),
    )
    expect(report.failures).toEqual([])
    expect(report.rowCleared).toEqual(["threads.locate"])
    expect(report.exempted).toEqual([expect.stringMatching(/^s1#exempt=declared:answer@/)])
    expect(report.digest).toBe(candidateDigest(HEAD, ["threads.locate#row-cleared", ...report.exempted]))
  })

  test("#given one capability under both markers #then the gate fails it under each", () => {
    const report = gateReport(
      input({
        base,
        head: head(unresolved.entries.filter((entry) => entry.id !== "threads.send")),
        body: "SDK-Parity-Changed: s1 answer\nSDK-Parity-Row-Cleared: threads.send\n",
      }),
    )
    expect(report.failures).toContainEqual(
      expect.stringMatching(/^SDK-Parity-Changed: s1: its capability threads\.send is resolved/),
    )
  })
})
