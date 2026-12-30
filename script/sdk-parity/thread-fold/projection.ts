import { isDeepStrictEqual as same } from "node:util"
import rules from "./projections.json"
import { caseDigest, sameSchema } from "./proof"
import type { Row } from "../schema"
import type { DiscoveredTool } from "../tool-check"
import { callProblems, type EffectEvidence } from "../conformance"
import { fixtureSetup, PORT_CONTEXT } from "../conformance-run"
import { loadScenarioTable } from "../scenario-table"

type Rule = {
  tool: string
  baseRow: string
  baseTool: string
  aliases: Record<string, string>
  delta: readonly { path: string; before?: unknown; after?: unknown }[]
}
const rulesById: Record<string, Rule> = rules
const deadline = {
  type: "integer",
  minimum: 1,
  maximum: 2147483647,
  description: "Milliseconds before the call times out.",
}
/** Leaf-by-leaf changes: a changed sibling or projection not in the reviewed list is refused. */
function changes(before: unknown, after: unknown, path = ""): unknown[] {
  if (same(before, after)) return []
  if (Array.isArray(before) !== Array.isArray(after))
    return [{ path, ...(before === undefined ? {} : { before }), ...(after === undefined ? {} : { after }) }]
  if (before === null || after === null || typeof before !== "object" || typeof after !== "object")
    return [{ path, ...(before === undefined ? {} : { before }), ...(after === undefined ? {} : { after }) }]
  return [...new Set([...Object.keys(before), ...Object.keys(after)])].flatMap((k) =>
    changes(Reflect.get(before, k), Reflect.get(after, k), path ? path + "." + k : k),
  )
}
export function projectionRule(
  id: string,
  base: Row | undefined,
  head: Row | undefined,
  oldTool: DiscoveredTool | undefined,
  tool: DiscoveredTool | undefined,
  evidence: readonly EffectEvidence[],
) {
  const rule = rulesById[id]
  const errors: string[] = []
  if (!rule || !base || !head || !oldTool || !tool) return [id + ": missing exact source or replacement"]
  if (
    caseDigest(base) !== rule.baseRow ||
    caseDigest(oldTool) !== rule.baseTool ||
    oldTool.name !== rule.tool ||
    tool.name !== oldTool.name
  )
    return [id + ": not the declared base row and registered tool"]
  const canon = (a: unknown[]) => a.map(caseDigest).sort()
  if (!same(canon(changes(base, head)), canon([...rule.delta])))
    errors.push(id + ": row changed outside exact vocabulary/fold transform")
  const orig = oldTool.parameters,
    properties = { ...orig.properties, deadline_ms: deadline } as Record<string, unknown>
  const aliases = Object.entries(rule.aliases)
  for (const [alias, field] of aliases) {
    if (!Object.hasOwn(properties, field)) return [id + ": alias without canonical field"]
    properties[alias] = properties[field]
  }
  const required = (orig.required ?? []).filter((k) => !aliases.some(([, field]) => k === field))
  const allOf = (orig.required ?? [])
    .filter((k) => !required.includes(k))
    .map((k) => ({
      anyOf: [k, ...aliases.filter(([, field]) => field === k).map(([alias]) => alias)].map((key) => ({
        required: [key],
      })),
    }))
  if (!sameSchema(tool.parameters, { ...orig, properties, required, ...(allOf.length ? { allOf } : {}) }))
    errors.push(id + ": wrong registered schema, required alias group, or deadline units")
  const records = ["baseline", "before", "enough"].map((k) =>
    evidence.find((e) => e.row === id && e.scenario === id + "/deadline-" + k),
  )
  const scenarios = loadScenarioTable().flatMap((table) => table.scenarios)
  for (const record of records) {
    if (!record) continue
    const declared = scenarios.find((scenario) => scenario.id === record.scenario)
    if (
      !declared ||
      !same(
        {
          kind: record.kind,
          input: record.input,
          given: record.given,
          setup: record.setup,
          expect: record.expect,
          target: record.target,
          refusal: record.refusal,
          refusalFrom: record.refusalFrom,
          answer: record.answer,
        },
        {
          kind: declared.kind,
          input: declared.input,
          given: declared.given ?? [],
          setup: fixtureSetup(declared).setup,
          expect: declared.expect,
          target: declared.target,
          refusal: declared.refusal,
          refusalFrom: declared.refusal_from,
          answer: declared.answer,
        },
      ) ||
      record.steps?.length
    )
      errors.push(record.scenario + ": evidence differs from the declared scenario")
    // Deadline probes bind to their table declarations, outside the row's clearing-scenario set.
    errors.push(...callProblems(head, record, PORT_CONTEXT))
  }
  const [baseline, short, long] = records
  const op = id === "threads.create" ? "open_session" : id === "threads.send" ? "insert_delivery" : "get_messages"
  const called = (e: EffectEvidence | undefined) => e?.observed.filter((c) => c.op === op).length
  if (
    records.some((r) => !r || r.member !== id || r.threw || r.unstableAnswer) ||
    !baseline ||
    !long ||
    !short ||
    baseline.code ||
    long.code ||
    short.code !== "timeout" ||
    called(baseline) !== 1 ||
    called(long) !== 1 ||
    called(short) !== 0 ||
    !same(
      short.observed.map((c) => [c.port, c.op]),
      [["host", "list_sessions"]],
    ) ||
    !same(short.input, { ...baseline.input, deadline_ms: 1 }) ||
    !same(long.input, { ...baseline.input, deadline_ms: 600 }) ||
    !same(short.given, baseline.given) ||
    !same(long.given, baseline.given)
  )
    errors.push(id + ": missing actual 1ms/600ms pre-effect deadline pair")
  return errors
}
