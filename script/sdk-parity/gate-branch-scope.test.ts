import { describe, expect, test } from "bun:test"

import { gateReport } from "./gate"
import { input, rows, text } from "./gate-fixture"
import type { Outcome } from "./scenario-run"
import type { FieldSchema, Row } from "./schema"
import type { DiscoveredTool } from "./tool-check"
import { SCENARIOS } from "./scenarios"

// Two rules of the changed-capability gate, each with the change it admits and the changes it still refuses:
// (A) an unresolved row's tool binding is held to the fields that binding reads, so a field only another branch reads
// does not move it; (B) a usage block may gain the verb of a row this pull request resolves, and nothing else.

describe("(A) an unresolved row's tool schema is compared on the fields its binding reads", () => {
  const sendTool = (properties: Record<string, FieldSchema>): DiscoveredTool[] => [
    { name: "thread_send", parameters: { properties } },
  ]
  const schemaFailure = expect.stringContaining("threads.send: tool thread_send changed its input schema")

  test("#given a field no binding of threads.send reads is added to thread_send #then threads.send is not flagged", () => {
    const report = gateReport(
      input({
        base: { ...input().base, tools: sendTool({ message: { type: "string" } }) },
        head: { ...input().head, tools: sendTool({ message: { type: "string" }, resume_only: { type: "boolean" } }) },
      }),
    )
    expect(report.failures).not.toContainEqual(schemaFailure)
  })

  test("#given a field the threads.send binding reads is added #then it still fails", () => {
    const report = gateReport(
      input({
        base: { ...input().base, tools: sendTool({ message: { type: "string" } }) },
        head: { ...input().head, tools: sendTool({ message: { type: "string" }, summary: { type: "string" } }) },
      }),
    )
    expect(report.failures).toContainEqual(schemaFailure)
  })

  test("#given a read field becomes required #then it still fails", () => {
    const tools = (required: string[]): DiscoveredTool[] => [
      { name: "thread_send", parameters: { properties: { message: { type: "string" } }, required } },
    ]
    const report = gateReport(
      input({ base: { ...input().base, tools: tools([]) }, head: { ...input().head, tools: tools(["message"]) } }),
    )
    expect(report.failures).toContainEqual(schemaFailure)
  })
})

describe("(B) a usage block may gain the verb of a row this pull request resolves", () => {
  const IDS = ["native-thread-usage", "native-thread-help"]
  const scenarios = SCENARIOS.filter((scenario) => IDS.includes(scenario.id))
  // The merge base's outcomes frozen before the verb existed, so the controls keep their base once a pull request adds it.
  const frozen = JSON.parse(text("script/sdk-parity/presentation-before.fixture.json")) as Record<string, Outcome>
  const base = Object.fromEntries(IDS.map((id) => [id, frozen[id] ?? {}]))
  const HEADER = "usage: omo thread <list|send|read|close> [options] [--json]"
  const RESUME = "  resume    <target>  (interrupted runs only)"
  const onStreams = (change: (stream: string) => string) => (outcome: Outcome) => ({
    ...outcome,
    stdout: change(`${outcome["stdout"]}`),
    stderr: change(`${outcome["stderr"]}`),
  })
  const addResume = onStreams((stream) => {
    if (!stream.includes(HEADER)) return stream
    const lines = stream
      .replace(HEADER, "usage: omo thread <list|send|read|close|resume> [options] [--json]")
      .split("\n")
    let after = lines.findIndex((line) => line.startsWith("  close ")) + 1
    while (/^ {3,}\S/.test(lines[after] ?? "")) after += 1
    lines.splice(after, 0, RESUME)
    return lines.join("\n")
  })
  const list = rows.find((row) => row.id === "threads.list") as Row
  const resumeRow: Row = {
    ...list,
    id: "threads.resume",
    sdk: "threads.resume",
    today: "yes",
    cli: [
      { ...list.cli[0], route: ["thread", "resume"], flags: {}, positionals: {}, values: [] } as Row["cli"][number],
    ],
    tool: [],
    scenarios: { effect: [], refusal: [] },
  }
  const run = (edit: (outcome: Outcome) => Outcome, headRows: readonly Row[], body: string) => {
    const head = Object.fromEntries(IDS.map((id) => [id, edit(base[id] ?? {})]))
    return gateReport(
      input({
        scenarios,
        base: {
          ...input().base,
          rows: before,
          outcomes: base,
          unresolved: [
            ...(input().base.unresolved ?? []),
            { id: "threads.list", gap: "synthetic pre-resume list", slice: "T1b", issue: "#fixture" },
          ],
        },
        head: {
          ...input().head,
          rows: headRows,
          outcomes: head,
          unresolved: [
            ...input().head.unresolved,
            { id: "threads.list", gap: "synthetic pre-resume list", slice: "T1b", issue: "#fixture" },
          ],
        },
        goldens: { base, head },
        body,
      }),
    )
  }
  // The registry before the verb existed; the tree's own rows may already carry it once a pull request adds it.
  const before = rows.filter((row) => row.id !== "threads.resume")
  const cleared = "SDK-Parity-Row-Cleared: threads.resume"

  test("#given the fixture #then both scenarios carry the header and the close entry the edit extends", () => {
    for (const id of IDS) expect(JSON.stringify(base[id])).toContain("close ")
    for (const id of IDS) expect(addResume(base[id] ?? {})).not.toEqual(base[id])
  })

  test("#given the resume verb added with its row resolved and cleared here #then both scenarios pass as presentation", () => {
    const report = run(addResume, [...before, resumeRow], cleared)
    expect(report.failures).toEqual([])
    expect(report.presentation).toEqual(IDS.toSorted())
  })

  test("#given the same verb with no resolved row naming its route #then both scenarios fail", () => {
    const report = run(addResume, before, "")
    expect(report.presentation).toEqual([])
    for (const id of IDS)
      expect(report.failures).toContainEqual(expect.stringContaining(`scenario ${id} answers differently`))
  })

  test("#given the verb added and an existing entry reworded #then both scenarios fail", () => {
    const reworded = (outcome: Outcome) =>
      onStreams((stream) => stream.replace(/^( {2}close +)(\S)/m, "$1closes $2"))(addResume(outcome))
    const report = run(reworded, [...before, resumeRow], cleared)
    expect(report.presentation).toEqual([])
  })

  test("#given the verb added and the header changed beyond it #then both scenarios fail", () => {
    const header = (outcome: Outcome) =>
      onStreams((stream) => stream.replace("[options] [--json]", "[options]"))(addResume(outcome))
    const report = run(header, [...before, resumeRow], cleared)
    expect(report.presentation).toEqual([])
  })

  test("#given an existing verb removed while another is added #then both scenarios fail", () => {
    const swap = (outcome: Outcome) =>
      onStreams((stream) =>
        stream
          .split("\n")
          .filter((line) => !line.startsWith("  read "))
          .join("\n"),
      )(addResume(outcome))
    const report = run(swap, [...before, resumeRow], cleared)
    expect(report.presentation).toEqual([])
  })
})
