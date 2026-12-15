import { expect, test } from "bun:test"
import { Check } from "typebox/value"
import { registeredThreadSchema } from "./aliases"
import { parseThreadParams } from "./parse"
import { threadToolParamSchemas } from "./params"
import type { ThreadToolName } from "./param-types"
const cases: readonly (readonly [ThreadToolName, string, string, Record<string, unknown>, unknown, unknown])[] = [
  ["thread_read", "thread", "thread_id", { thread: "peer" }, "peer", "other"],
  ["thread_send", "message", "text", { thread: "peer", message: "hello" }, "hello", "no"],
  ["thread_create", "prompt", "message", { prompt: "first" }, "first", "second"],
  ["thread_list", "limit", "tail", { limit: 2 }, 2, 3],
  ["thread_list", "limit", "last", { limit: 2 }, 2, 3],
  ["thread_list", "limit", "count", { limit: 2 }, 2, 3],
  ["thread_list", "query", "search", { query: "needle" }, "needle", "different"],
  ["thread_set_reasoning", "reasoning", "level", { thread: "peer", reasoning: "high" }, "high", "low"],
  ["thread_set_reasoning", "reasoning", "thinking", { thread: "peer", reasoning: "high" }, "high", "low"],
  ["thread_set_reasoning", "reasoning", "thinking_level", { thread: "peer", reasoning: "high" }, "high", "low"],
  ["thread_send", "delivery", "mode", { thread: "peer", message: "hello", delivery: "auto" }, "auto", "steer"],
  ["thread_rename", "name", "title", { thread: "peer", name: "new" }, "new", "old"],
  ["thread_read", "deadline_ms", "timeout", { thread: "peer", deadline_ms: 6 }, 6, 7],
  ["thread_create", "deadline_ms", "timeout", { deadline_ms: 6 }, 6, 7],
  ["thread_send", "deadline_ms", "timeout", { thread: "peer", message: "hi", deadline_ms: 6 }, 6, 7],
  ["thread_handoff", "deadline_ms", "timeout", { thread: "peer", message: "hi", deadline_ms: 6 }, 6, 7],
  ["thread_read", "max_bytes", "limit_bytes", { thread: "peer", max_bytes: 64 }, 64, 32],
  ["thread_read", "max_bytes", "bytes", { thread: "peer", max_bytes: 64 }, 64, 32],
]
test.each(cases)(
  "%s shares %s and %s before validation and receipt hashing",
  (name, canonical, alias, input, value, other) => {
    const ref = threadToolParamSchemas[name],
      host = registeredThreadSchema(name, ref)
    const optional = { ...input }
    delete optional[canonical]
    const one = { ...optional, [alias]: value },
      both = { ...input, [alias]: value }
    for (const sample of [input, one, both]) {
      expect(Check(host, sample)).toBe(true)
      expect(parseThreadParams(ref, sample, { tool: name })).toEqual({ kind: "ok", value: input })
    }
    expect(parseThreadParams(ref, { ...input, [alias]: other }, { tool: name })).toMatchObject({
      kind: "error",
      error: { code: "invalid_arguments", details: { field: alias, canonical } },
    })
    expect(parseThreadParams(ref, { ...one, unregistered_field: 1 }, { tool: name })).toMatchObject({
      kind: "error",
      error: { code: "invalid_arguments", details: { field: "unregistered_field" } },
    })
    if ((ref.required as readonly string[] | undefined)?.includes(canonical)) {
      expect(Check(host, optional)).toBe(false)
      expect(parseThreadParams(ref, optional, { tool: name }).kind).toBe("error")
    }
  },
)
