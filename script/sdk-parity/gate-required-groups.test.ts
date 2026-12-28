import { expect, test } from "bun:test"
import { createRequire } from "node:module"
import { registeredThreadSchema } from "../../packages/omo-senpi/src/components/thread/contracts/aliases"
import { ThreadReadParams } from "../../packages/omo-senpi/src/components/thread/contracts/params"
import { gateReport } from "./gate"
import { input, rows } from "./gate-fixture"
import { readFields, schemaDifferences, toolProblems, type DiscoveredTool } from "./tool-check"
const { Check } = createRequire(new URL("../../packages/omo-senpi/package.json", import.meta.url))("typebox/value") as {
  Check(schema: unknown, value: unknown): boolean
}
const original = registeredThreadSchema("thread_read", ThreadReadParams)
const tools = (parameters: DiscoveredTool["parameters"]) => [{ name: "thread_read", parameters }]
const readRows = rows.filter((r) => r.id === "threads.read")
const fail = expect.stringContaining("threads.read: tool thread_read changed its input schema")
const gate = (changed: DiscoveredTool["parameters"]) =>
  gateReport(
    input({ base: { ...input().base, tools: tools(original) }, head: { ...input().head, tools: tools(changed) } }),
  ).failures
test("without a fold, every read binding retains the address alternatives and its actual required fields", () => {
  expect(gate(original)).not.toContainEqual(fail)
  const cases = [
    { allOf: [], sample: {}, before: false },
    { allOf: [{ anyOf: [{ required: ["thread"] }] }], sample: { thread_id: "test" }, before: true },
    { allOf: [...(original.allOf ?? []), { required: ["all_scope"] }], sample: { thread: "test" }, before: true },
  ]
  for (const { allOf, sample, before } of cases) {
    const changed = { ...original, allOf }
    expect(Check(original, sample)).toBe(before)
    expect(Check(changed, sample)).toBe(!before)
    expect(gate(changed)).toContainEqual(fail)
    expect(toolProblems(tools(changed), readRows).length).toBeGreaterThan(0)
    for (const entry of readRows.flatMap((r) => r.tool))
      expect(
        schemaDifferences(readFields(original, entry.reads), readFields(changed, entry.reads), entry.branch),
      ).not.toEqual([])
  }
})
test("a wait-only constraint does not change the receipt binding", () => {
  const receipt = readRows.flatMap((r) => r.tool).find((e) => e.branch === "receipt")
  if (!receipt) throw Error("missing receipt")
  const changed = { ...original, allOf: [...(original.allOf ?? []), { required: ["wait_ms"] }] }
  expect(schemaDifferences(readFields(original, receipt.reads), readFields(changed, receipt.reads), "receipt")).toEqual(
    [],
  )
})
