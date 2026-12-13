import { isDeepStrictEqual as same } from "node:util"
import type { GateInput } from "../gate"
import type { Outcome } from "../scenario-run"
import { caseDigest, sameSchema } from "./proof"
import rules from "./projections.json"

const baseSchemaHashes: Readonly<Record<string, string>> = {
  thread_create: "c4fac281f01fedbc11326a8e469ca7592af3f706ff0d24cc0f7ef8e9b3f7e25d",
  thread_handoff: "bd45fb716170ad2406b844e6edb638aab502785f5c6c805a9c431960a505cad4",
  thread_read: "ee5163c6c5a62dffa6decb5b656c162941489648800907dd9a6b6fbaf8ddfce6",
  thread_send: "595d86043c8c4274cd46fd007b1fb154ac592dc6849f1212ef66a7aac90a325e",
  thread_set_reasoning: "28b391092119af0bdb216c4f444d90df352d9f43d769ec26bfe590d0a1a15690",
}
const names = {
  thread_create: "threads.create",
  thread_handoff: "threads.handoff",
  thread_read: "threads.read",
  thread_send: "threads.send",
  thread_set_reasoning: "threads.setReasoning",
} as const
const deadline = {
  type: "integer",
  minimum: 1,
  maximum: 2147483647,
  description: "Milliseconds before the call times out.",
}
export type GuidanceTrace = { id: string; input: Record<string, unknown>; answer: unknown; ports: string[] }
export function guidanceProof(
  scenarios: GateInput["scenarios"],
  base: GateInput["base"],
  head: GateInput["head"],
  traces: readonly GuidanceTrace[],
  original: Readonly<Record<string, Outcome>>,
) {
  const failures: string[] = [],
    pairs: Record<string, { before: Outcome; after: Outcome }> = {},
    marks: string[] = []
  for (const [tool, capability] of Object.entries(names)) {
    const id = "unknown-field-" + tool,
      s = scenarios.find((s) => s.id === id),
      b = base.tools.find((t) => t.name === tool),
      h = head.tools.find((t) => t.name === tool),
      before = base.outcomes[id],
      after = head.outcomes[id]
    if (
      !s ||
      s.surface !== "tool" ||
      s.tool !== tool ||
      s.capability !== capability ||
      !same(
        Object.keys(s.args).filter((k) => k === "unknown_field"),
        ["unknown_field"],
      ) ||
      !b ||
      !h ||
      !before ||
      !after ||
      caseDigest(b) !== baseSchemaHashes[tool] ||
      !same(original[id], before)
    ) {
      failures.push(id + ": wrong case, base schema or original golden")
      continue
    }
    const aliases: Record<string, string> =
      tool === "thread_set_reasoning"
        ? { thread_id: "thread", level: "reasoning", thinking: "reasoning", thinking_level: "reasoning" }
        : tool === "thread_handoff"
          ? rules["threads.send"].aliases
          : rules[capability as keyof typeof rules].aliases
    const old = b.parameters.properties ?? {},
      fields: Record<string, unknown> =
        tool === "thread_set_reasoning"
          ? Object.fromEntries(Object.entries(old).map(([k, v]) => [k === "level" ? "reasoning" : k, v]))
          : { deadline_ms: deadline, ...old }
    const props = { ...fields, ...Object.fromEntries(Object.entries(aliases).map(([a, c]) => [a, fields[c]])) }
    const required = (b.parameters.required ?? []).map((f) =>
      tool === "thread_set_reasoning" && f === "level" ? "reasoning" : f,
    )
    const kept = required.filter((f) => !Object.values(aliases).includes(f))
    const group = required
      .filter((f) => !kept.includes(f))
      .map((f) => ({
        anyOf: [f, ...Object.keys(aliases).filter((a) => aliases[a] === f)].map((k) => ({ required: [k] })),
      }))
    if (
      !sameSchema(h.parameters, {
        ...b.parameters,
        properties: props,
        required: kept,
        ...(group.length ? { allOf: group } : {}),
      })
    ) {
      failures.push(id + ": unapproved candidate schema")
      continue
    }
    const args = Object.fromEntries(Object.entries(s.args).filter(([k]) => k !== "unknown_field"))
    const expected = (accepted: string[], input: Record<string, unknown>) => {
      const corrected = "tool." + tool + "(" + JSON.stringify(input) + ")"
      return {
        result: {
          kind: "error",
          error: {
            code: "invalid_arguments",
            message: 'This tool takes no field "unknown_field" Nothing was done.',
            next_action:
              'Call the tool again without "unknown_field": ' + corrected + ". It takes: " + accepted.join(", ") + ".",
            details: { field: "unknown_field", accepted, corrected_call: corrected },
          },
        },
      }
    }
    const canon = Object.fromEntries(Object.entries(args).map(([k, v]) => [aliases[k] ?? k, v]))
    const trace = traces.filter((t) => t.id === id)
    if (
      !same(before, expected(Object.keys(old), args)) ||
      !same(after, expected(Object.keys(fields), canon)) ||
      trace.length !== 1 ||
      !same(trace[0]?.ports, []) ||
      !same(trace[0]?.input, s.args) ||
      !same(trace[0]?.answer, Reflect.get(after, "result"))
    ) {
      failures.push(id + ": changed refusal, corrected call, or effects")
      continue
    }
    pairs[id] = { before, after }
    marks.push(id + "#vocabulary-proof=" + caseDigest(before) + ":" + caseDigest(after))
  }
  return { failures, pairs, marks }
}
