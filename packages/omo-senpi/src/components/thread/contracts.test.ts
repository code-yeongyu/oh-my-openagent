import { describe, expect, test } from "bun:test"

import type { ThreadErrorCode } from "./errors"
import { THREAD_ERROR_CODES, isThreadErrorCode, threadToolFailure } from "./index"
import {
  ThreadCreateParams,
  ThreadDeliveryMode,
  ThreadSendParams,
  parseThreadParams,
  threadToolParamSchemas,
} from "./index"

const VALID_SAMPLES: Record<keyof typeof threadToolParamSchemas, unknown> = {
  thread_create: { name: "payments-lane" },
  thread_list: { all_scope: true, state: ["archived", "idle"] },
  thread_read: { thread: "019233a1-7c2e-7bbb", cursor: "rev12:seq40", max_bytes: 65536 },
  thread_send: { thread: "019233a1-7c2e-7bbb", message: "Continue the payments migration.", delivery: "auto" },
  thread_interrupt: { thread: "019233a1-7c2e-7bbb", turn_id: "turn-7" },
  thread_retract: { thread: "019233a1-7c2e-7bbb", turn_id: "8", idempotency_key: "retract-1" },
  thread_restart: { thread: "019233a1-7c2e-7bbb", interrupt: true },
  thread_close: { thread: "019233a1-7c2e-7bbb", idempotency_key: "close-1" },
  thread_handoff: {
    thread: "payments",
    match: "fuzzy",
    message: "Pick this up where it stopped.",
    delivery: "follow_up",
  },
  thread_rename: { thread: "019233a1-7c2e-7bbb", name: "payments-lane-2" },
  thread_set_model: { thread: "019233a1-7c2e-7bbb", model: "claude-opus-4" },
  thread_set_reasoning: { thread: "019233a1-7c2e-7bbb", reasoning: "high" },
  thread_archive: { thread: "019233a1-7c2e-7bbb", archived: false },
  harnesses: { account: true },
  devices: {},
}

const NEGATED_USE = /do not use|don't use|never use/i

function collectDescriptions(node: unknown, into: string[] = []): string[] {
  if (Array.isArray(node)) {
    for (const item of node) collectDescriptions(item, into)
    return into
  }
  if (typeof node === "object" && node !== null) {
    for (const [key, value] of Object.entries(node)) {
      if (key === "description" && typeof value === "string") into.push(value)
      else collectDescriptions(value, into)
    }
  }
  return into
}

describe("thread tool param schemas", () => {
  test("#given the nine thread tools #when the family is inspected #then every verb token is unique behind the shared thread_ prefix (R1)", () => {
    expect(Object.keys(threadToolParamSchemas)).toEqual([
      "thread_create",
      "thread_list",
      "thread_read",
      "thread_send",
      "thread_interrupt",
      "thread_restart",
      "thread_retract",
      "thread_close",
      "thread_handoff",
      "thread_rename",
      "thread_set_model",
      "thread_set_reasoning",
      "thread_archive",
      "harnesses",
      "devices",
    ])

    const verbs = Object.keys(threadToolParamSchemas).map((name) => name.replace(/^thread_/, ""))
    expect(new Set(verbs).size).toBe(verbs.length)
  })

  test("#given a valid sample per tool #when parsed #then every schema accepts it and returns the value unchanged", () => {
    for (const [tool, sample] of Object.entries(VALID_SAMPLES)) {
      const outcome = parseThreadParams(threadToolParamSchemas[tool as keyof typeof threadToolParamSchemas], sample)
      if (outcome.kind !== "ok") throw new Error(`${tool} rejected its valid sample: ${outcome.error.code}`)
      const parsed: unknown = outcome.value
      expect(parsed).toEqual(sample)
    }
  })

  test("#given an explicit steer send #when parsed #then it needs no auto-only fields and validates", () => {
    const outcome = parseThreadParams(ThreadSendParams, {
      thread: "019233a1-7c2e-7bbb",
      message: "Redirect: use the new schema.",
      delivery: "steer",
      expected_turn_id: "turn-7",
    })
    expect(outcome.kind).toBe("ok")
  })

  test("#given the delivery mode field #when inspected #then it is a three-state enum, not a boolean (R6)", () => {
    const literals = ThreadDeliveryMode.anyOf.map((member) => member.const)
    expect(literals).toEqual(["auto", "steer", "follow_up"])
  })
})

describe("thread_rename params", () => {
  test("#given a thread and a new label #when parsed #then the payload validates", () => {
    const outcome = parseThreadParams(threadToolParamSchemas.thread_rename, {
      thread: "019233a1-7c2e-7bbb",
      name: "payments-lane-2",
    })
    expect(outcome.kind).toBe("ok")
  })

  test("#given a rename payload missing thread #when parsed #then it is accepted so the tool can rename this session", () => {
    const outcome = parseThreadParams(threadToolParamSchemas.thread_rename, { name: "x" })
    expect(outcome).toMatchObject({ kind: "ok", value: { name: "x" } })
  })

  test("#given a close payload missing thread #when parsed #then it is accepted so the tool can close this session", () => {
    const outcome = parseThreadParams(threadToolParamSchemas.thread_close, {})
    expect(outcome).toMatchObject({ kind: "ok", value: {} })
  })
})

describe("thread_set_model params", () => {
  test("#given a thread and a bare model id #when parsed #then the payload validates", () => {
    const outcome = parseThreadParams(threadToolParamSchemas.thread_set_model, {
      thread: "019233a1-7c2e-7bbb",
      model: "gpt",
    })
    expect(outcome.kind).toBe("ok")
  })

  test("#given a model fragment plus a provider #when parsed #then the payload validates", () => {
    const outcome = parseThreadParams(threadToolParamSchemas.thread_set_model, {
      thread: "019233a1-7c2e-7bbb",
      model: "x",
      provider: "openai",
    })
    expect(outcome.kind).toBe("ok")
  })

  test("#given a set_model payload missing model #when parsed #then it returns invalid_arguments as data", () => {
    const outcome = parseThreadParams(threadToolParamSchemas.thread_set_model, { thread: "019233a1-7c2e-7bbb" })
    expect(outcome).toMatchObject({ kind: "error", error: { code: "invalid_arguments" } })
  })
})

describe("thread_set_reasoning params", () => {
  test("#given a thread and a thinking level #when parsed #then the payload validates", () => {
    const outcome = parseThreadParams(threadToolParamSchemas.thread_set_reasoning, {
      thread: "019233a1-7c2e-7bbb",
      level: "high",
    })
    expect(outcome.kind).toBe("ok")
  })

  test("#given a level scoped to the current turn #when parsed #then the payload validates", () => {
    const outcome = parseThreadParams(threadToolParamSchemas.thread_set_reasoning, {
      thread: "019233a1-7c2e-7bbb",
      level: "low",
      scope: "turn",
    })
    expect(outcome.kind).toBe("ok")
  })

  test("#given an off-catalog level #when parsed #then it returns invalid_arguments as data", () => {
    const outcome = parseThreadParams(threadToolParamSchemas.thread_set_reasoning, {
      thread: "019233a1-7c2e-7bbb",
      level: "ultra",
    })
    expect(outcome).toMatchObject({ kind: "error", error: { code: "invalid_arguments" } })
  })

  test("#given an off-catalog scope #when parsed #then it returns invalid_arguments as data", () => {
    const outcome = parseThreadParams(threadToolParamSchemas.thread_set_reasoning, {
      thread: "019233a1-7c2e-7bbb",
      level: "low",
      scope: "forever",
    })
    expect(outcome).toMatchObject({ kind: "error", error: { code: "invalid_arguments" } })
  })

  test("#given the level field #when inspected #then it is exactly the seven wire thinking levels", () => {
    const literals = threadToolParamSchemas.thread_set_reasoning.properties.reasoning.anyOf.map(
      (member) => member.const,
    )
    expect(literals).toEqual(["off", "minimal", "low", "medium", "high", "xhigh", "max"])
  })
})

describe("parseThreadParams data-error contract", () => {
  test("#given a thread_send payload missing thread #when parsed #then it returns a DATA error object, never a throw", () => {
    let thrown: unknown
    const outcome = (() => {
      try {
        return parseThreadParams(ThreadSendParams, { message: "Continue the payments migration." })
      } catch (error) {
        thrown = error
        return undefined
      }
    })()

    expect(thrown).toBeUndefined()
    expect(outcome).toMatchObject({ kind: "error", error: { code: "invalid_arguments" } })
    if (outcome?.kind !== "error") throw new Error("expected error")
    expect(outcome.error.message.length).toBeGreaterThan(0)
    expect(outcome.error.next_action.length).toBeGreaterThan(0)
  })

  test("#given a deeply malformed thread_send payload #when parsed #then it still returns the same DATA error code", () => {
    const outcome = parseThreadParams(ThreadSendParams, { thread: 123, message: null })
    expect(outcome).toMatchObject({ kind: "error", error: { code: "invalid_arguments" } })
  })

  test("#given a wrongly typed thread_create payload #when parsed #then it returns a DATA error", () => {
    const outcome = parseThreadParams(ThreadCreateParams, { name: 42 })
    expect(outcome.kind).toBe("error")
  })
})

// The wrong calls the fleet census (#15073) found agents making: each is still refused with the same code and message,
// and the refusal now carries the corrected call as the agent writes it in an eval cell.
const T = "019233a1-7c2e-7bbb"
const CENSUS_REFUSALS: readonly {
  readonly tool: keyof typeof threadToolParamSchemas
  readonly call: Record<string, unknown>
  readonly field: string
  readonly suggestion?: string
}[] = [
  { tool: "thread_read", call: { thread: T, mode: "status" }, field: "mode" },
  { tool: "thread_read", call: { thread: T, query: "review" }, field: "query" },
  { tool: "thread_list", call: { message: "x" }, field: "message" },
  { tool: "thread_create", call: { _p: 1 }, field: "_p" },
  { tool: "thread_create", call: { bogus: 1 }, field: "bogus" },
]

// The census's predicted names (#15073) that name a field the tool has: each maps to that field, on every caller.
const CENSUS_MAPPED: readonly {
  readonly tool: keyof typeof threadToolParamSchemas
  readonly call: Record<string, unknown>
  readonly value: Record<string, unknown>
}[] = [
  { tool: "thread_read", call: { thread: T, timeout: 5000 }, value: { thread: T, deadline_ms: 5000 } },
  {
    tool: "thread_send",
    call: { thread: T, message: "hi", timeout: 60 },
    value: { thread: T, message: "hi", deadline_ms: 60 },
  },
  { tool: "thread_send", call: { thread: T, text: "hi" }, value: { thread: T, message: "hi" } },
  { tool: "thread_set_reasoning", call: { thread: T, reasoning: "high" }, value: { thread: T, reasoning: "high" } },
  { tool: "thread_set_reasoning", call: { thread_id: T, level: "high" }, value: { thread: T, reasoning: "high" } },
  { tool: "thread_read", call: { thread: T, tail: 6 }, value: { thread: T, limit: 6 } },
  { tool: "thread_read", call: { thread: T, lines: 6 }, value: { thread: T, limit: 6 } },
  { tool: "thread_read", call: { thread: T, count: 6 }, value: { thread: T, limit: 6 } },
  { tool: "thread_read", call: { thread: T, last: 6 }, value: { thread: T, limit: 6 } },
  { tool: "thread_read", call: { thread: T, limit_bytes: 4096 }, value: { thread: T, max_bytes: 4096 } },
  { tool: "thread_read", call: { thread: T, bytes: 4096 }, value: { thread: T, max_bytes: 4096 } },
  { tool: "thread_read", call: { thread: T, wait_ms: 0 }, value: { thread: T, wait_ms: 0 } },
  {
    tool: "thread_send",
    call: { thread: T, message: "hi", mode: "steer" },
    value: { thread: T, message: "hi", delivery: "steer" },
  },
  {
    tool: "thread_handoff",
    call: { thread: T, message: "hi", mode: "follow_up" },
    value: { thread: T, message: "hi", delivery: "follow_up" },
  },
  { tool: "thread_list", call: { limit: 5 }, value: { limit: 5 } },
  { tool: "thread_list", call: { query: "gw-29" }, value: { query: "gw-29" } },
  { tool: "thread_list", call: { search: "gw-29" }, value: { query: "gw-29" } },
  { tool: "thread_create", call: { all_scope: true }, value: { all_scope: true } },
  { tool: "thread_create", call: { title: "lane" }, value: { name: "lane" } },
  { tool: "thread_create", call: { message: "build it" }, value: { prompt: "build it" } },
  { tool: "thread_create", call: { mode: "steer" }, value: { delivery: "steer" } },
  { tool: "thread_create", call: { thinking: "high" }, value: { reasoning: "high" } },
  { tool: "thread_create", call: { thinking_level: "high" }, value: { reasoning: "high" } },
  {
    tool: "thread_set_model",
    call: { thread: T, model: "openai/gpt-x", reasoning: "medium" },
    value: { thread: T, model: "openai/gpt-x", reasoning: "medium" },
  },
  { tool: "thread_rename", call: { thread: T, title: "lane-2" }, value: { thread: T, name: "lane-2" } },
]

describe("the census's predicted names map to their fields (#15073)", () => {
  test.each(CENSUS_MAPPED.map((c) => [c.tool, JSON.stringify(c.call), c] as const))(
    "#given %s(%s) #when parsed by the tool or the SDK facade #then it is the call with the canonical field",
    (_tool, _shown, c) => {
      expect(parseThreadParams(threadToolParamSchemas[c.tool], c.call, { tool: c.tool })).toEqual({
        kind: "ok",
        value: c.value,
      })
      expect(parseThreadParams(threadToolParamSchemas[c.tool], c.call)).toEqual({ kind: "ok", value: c.value })
    },
  )

  test("#given an alias and its field with different values #when parsed #then it is refused naming both, nothing dropped", () => {
    const outcome = parseThreadParams(
      threadToolParamSchemas.thread_read,
      { thread: T, limit: 5, tail: 6 },
      {
        tool: "thread_read",
      },
    )
    expect(outcome).toMatchObject({
      kind: "error",
      error: { code: "invalid_arguments", details: { field: "tail", canonical: "limit" } },
    })
  })

  test("#given an alias and its field with the same value #when parsed #then it is the one field", () => {
    expect(parseThreadParams(threadToolParamSchemas.thread_read, { thread: T, limit: 5, tail: 5 })).toEqual({
      kind: "ok",
      value: { thread: T, limit: 5 },
    })
  })
})

describe("the census's wrong calls are refused with the corrected call (#15073)", () => {
  test.each(CENSUS_REFUSALS.map((c) => [c.tool, JSON.stringify(c.call), c] as const))(
    "#given %s(%s) #when parsed #then it is refused naming the field and the call that works",
    (_tool, _shown, c) => {
      const outcome = parseThreadParams(threadToolParamSchemas[c.tool], c.call, { tool: c.tool })
      if (outcome.kind !== "error") throw new Error(`${c.tool} accepted ${JSON.stringify(c.call)}`)
      expect(outcome.error.code).toBe("invalid_arguments")
      const details = outcome.error.details as Record<string, unknown>
      expect(details["field"]).toBe(c.field)
      expect(details["suggestion"]).toBe(c.suggestion)
      expect(details).not.toHaveProperty("aliases")
      const corrected = details["corrected_call"]
      expect(corrected).toStartWith(`tool.${c.tool}(`)
      expect(outcome.error.next_action).toContain(corrected as string)
      // Following the refusal's advice never meets the same refusal again.
      const args = JSON.parse((corrected as string).replace(/^tool\.\w+\(/, "").replace(/\)$/, "")) as unknown
      const again = parseThreadParams(threadToolParamSchemas[c.tool], args, { tool: c.tool })
      if (again.kind === "error")
        expect((again.error.details as Record<string, unknown> | undefined)?.["field"]).not.toBe(c.field)
    },
  )

  test("#given thread_send with wait #when refused #then next_action says the send never waits for the reply", () => {
    const outcome = parseThreadParams(
      threadToolParamSchemas.thread_send,
      { thread: T, message: "hi", wait: 60 },
      { tool: "thread_send" },
    )
    if (outcome.kind !== "error") throw new Error("accepted")
    expect(outcome.error.next_action).toContain("never waits for the reply")
  })

  test("#given no tool names itself (the SDK facade) #when a field is unknown #then the refusal is the shipped one, with no corrected call", () => {
    const outcome = parseThreadParams(threadToolParamSchemas.thread_read, { thread: T, unknown_limit: 5000 })
    if (outcome.kind !== "error") throw new Error("accepted")
    expect(outcome.error.message).toBe('This tool takes no field "unknown_limit" Nothing was done.')
    expect(outcome.error.next_action).toBe(
      'Call the tool again without "unknown_limit"; it takes: deadline_ms, thread, delivery_id, cursor, max_bytes, limit, from_start, wait_ms, all_scope, idempotency_key.',
    )
    expect(outcome.error.details).toEqual({
      field: "unknown_limit",
      accepted: [
        "deadline_ms",
        "thread",
        "delivery_id",
        "cursor",
        "max_bytes",
        "limit",
        "from_start",
        "wait_ms",
        "all_scope",
        "idempotency_key",
      ],
    })
  })
})

describe("thread error taxonomy", () => {
  test("#given the taxonomy #when inspected #then it is exactly the spec's code list with no duplicates", () => {
    expect([...THREAD_ERROR_CODES]).toEqual([
      "invalid_arguments",
      "caller_context_missing",
      "not_found",
      "reply_target_mismatch",
      "ambiguous_target",
      "scope_denied",
      "name_conflict",
      "not_resumable",
      "target_retired",
      "orphaned",
      "foreign_live_owner",
      "no_active_turn",
      "turn_conflict",
      "turn_active",
      "not_steerable",
      "message_too_large",
      "queue_full",
      "cursor_invalid",
      "cursor_stale",
      "idempotency_conflict",
      "idempotency_in_progress",
      "idempotency_uncertain",
      "delivered_unconfirmed",
      "prompt_not_started",
      "approval_unavailable",
      "approval_route_locked",
      "partial_commit",
      "unsupported",
      "overloaded",
      "transport_closed",
      "device_unavailable",
      "internal_error",
      "model_not_found",
      "model_ambiguous",
      "thinking_level_unsupported",
      "loop_detected",
      "pair_loop_guard",
      "chain_count_limit",
      "device_offline",
      "relay_requires_paid_plan",
      "device_service_unavailable",
      "signed_out",
      "alias_taken",
      "gateway_schema_too_new",
      "cancelled",
      "not_creator",
      "metadata_too_large",
      "not_applied",
    ])
    expect(new Set(THREAD_ERROR_CODES).size).toBe(THREAD_ERROR_CODES.length)
  })

  test("#given every taxonomy code #when a failure is constructed #then it is a ThreadToolFailure carrying the code and the next action", () => {
    for (const code of THREAD_ERROR_CODES) {
      const failure = threadToolFailure(code, "boom", "use an address from thread_list")
      expect(failure).toEqual({ code, message: "boom", next_action: "use an address from thread_list" })
      expect(isThreadErrorCode(failure.code)).toBe(true)
    }
  })

  test("#given an off-taxonomy code #when constructed #when guarded #then the guard rejects it and the factory refuses it", () => {
    expect(isThreadErrorCode("made_up_code")).toBe(false)
    const bogus = "made_up_code" as unknown as ThreadErrorCode
    expect(() => threadToolFailure(bogus, "m", "n")).toThrow(/unknown thread error code/)
  })
})

describe("schema wording lint (R3)", () => {
  test("#given every description string in every schema #when scanned #then none contains a negated-use phrase", () => {
    for (const [tool, schema] of Object.entries(threadToolParamSchemas)) {
      const descriptions = collectDescriptions(schema)
      expect(descriptions.length, `${tool} should describe its parameters`).toBeGreaterThan(0)
      for (const description of descriptions) {
        expect(description.match(NEGATED_USE), `${tool}: ${description}`).toBeNull()
      }
    }
    expect(collectDescriptions(ThreadSendParams).length).toBeGreaterThan(0)
  })
})
