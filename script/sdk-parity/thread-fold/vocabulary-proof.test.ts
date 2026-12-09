import { expect, test } from "bun:test"
import { guidanceProof } from "./vocabulary-outcome"
import { SCENARIOS } from "../scenarios"
import { discoverOmoTools } from "../tool-registry"
import { guidanceTraces } from "./guidance-trace"
import original from "./guidance-original.json"
import current from "../goldens.json"
import { goldenProblems } from "../golden-check"
import { readFileSync } from "node:fs"
import type { DiscoveredTool } from "../tool-check"
const baseTools: DiscoveredTool[] = JSON.parse(
  readFileSync(new URL("./guidance-base-tools.json", import.meta.url), "utf8"),
)
import type { GateInput } from "../gate"

test("the five real calls are bound to canonical schemas, complete refusal text, no side effect, and exact base/full candidate outcomes", async () => {
  const base: GateInput["base"] = { tools: baseTools, rows: [], outcomes: original, unresolved: [] }
  const traces = await guidanceTraces(),
    tools = await discoverOmoTools()
  const outcomes = Object.fromEntries(traces.map((t) => [t.id, { result: t.answer }]))
  const head: GateInput["head"] = { rows: [], tools, outcomes, unresolved: [] }
  const run = (end = head, obs = traces, scenarios = SCENARIOS) =>
    guidanceProof(scenarios, base, end, obs, original).failures
  expect(run()).toEqual([])
  const recorded = Object.fromEntries(Object.keys(outcomes).map((id) => [id, Reflect.get(current, id)]))
  expect(goldenProblems(recorded, outcomes, undefined)).toEqual([])
  expect(goldenProblems(original, outcomes, undefined)).toHaveLength(5)
  const k = "unknown-field-thread_read",
    value = outcomes[k]
  if (!value) throw Error(k)
  function changed(fn: (r: Record<string, unknown>) => void) {
    const copy = structuredClone(value)
    fn(Reflect.get(Object(copy.result), "error"))
    return { ...head, outcomes: { ...outcomes, [k]: copy } }
  }
  expect(
    run(
      changed((r) => {
        r.code = "timeout"
      }),
    ),
  ).not.toEqual([])
  expect(
    run(
      changed((r) => {
        r.message = "other wording"
      }),
    ),
  ).not.toEqual([])
  expect(
    run(
      changed((r) => {
        r.next_action = "another call"
      }),
    ),
  ).not.toEqual([])
  expect(
    run(
      changed((r) => {
        Reflect.get(Object(r.details), "accepted").push("extra")
      }),
    ),
  ).not.toEqual([])
  expect(
    run(
      head,
      traces.map((t) => (t.id === k ? { ...t, ports: ["store.write"] } : t)),
    ),
  ).not.toEqual([])
  const mutated = tools.map((t) =>
    t.name === "thread_read"
      ? {
          ...t,
          parameters: { ...t.parameters, properties: { ...t.parameters.properties, timeout: { type: "string" } } },
        }
      : t,
  )
  expect(run({ ...head, tools: mutated })).not.toEqual([])
  expect(
    run(
      head,
      traces,
      SCENARIOS.map((s) => (s.id === k ? { ...s, capability: "threads.create" } : s)),
    ),
  ).not.toEqual([])
  expect(
    run(
      head,
      traces,
      SCENARIOS.filter((s) => s.id !== k),
    ),
  ).not.toEqual([])
})
