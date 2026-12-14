import { describe, expect, test } from "bun:test"

import type { ThreadToolAnswer, ThreadToolResult } from "../contracts"
import { threadLink } from "../thread-link"
import type { ReceiptOperation } from "./receipts"
import { withGuidance } from "../refusal-texts"
import { queuedPromptGuidance } from "./prompt-guidance"
import { decodeResult, encodeResult } from "./receipt-record"

const INPUT = { thread: "dur-on-b", prompt: "carry on", idempotency_key: "create-wake-1" }

function createAnswer(delivery: Readonly<Record<string, unknown>>): ThreadToolResult {
  const queued = queuedPromptGuidance(delivery, "dur-on-b", "b")
  if (queued === undefined) throw new Error("the delivery is not one waiting on the thread's wake")
  const prompt = withGuidance({ delivery, deduplicated: false }, "next_action", queued.id, queued.slots)
  return { kind: "ok", thread: "dur-on-b", device: "b", prompt } as unknown as ThreadToolResult
}

const QUEUED = { kind: "follow_up", queue_position: 1, waiting_on: { kind: "wake", device: "b" } }

const row = {
  kind: "ok",
  thread: "t-1",
  name: "o",
  link: threadLink("t-1", "o"),
  state: "idle",
  status: "live",
  cwd: "/work",
  created_at: "2026-12-14T00:00:00Z",
  updated_at: null,
} as const
const delivery = { kind: "follow_up", queue_position: 1, waiting_on: { kind: "wake" } } as const
const model = { provider: "provider", id: "model" }
const answers = {
  thread_close: { kind: "ok", thread: "t-1", closed: true, reason: "closed", dropped_deliveries: ["job-1"] },
  thread_create: createAnswer(QUEUED),
  thread_send: { ...row, delivery, deduplicated: false, effective_mode: "follow_up" },
  thread_handoff: { ...row, delivery, deduplicated: false, resolved_by: "exact_name" },
  thread_interrupt: { kind: "ok", thread: "t-1", interrupted: true, background: { status: "not_supported" } },
  thread_retract: {
    kind: "ok",
    thread: "t-1",
    turn_id: "1",
    retracted: false,
    reason: "too_late",
    status: "completed",
  },
  thread_rename: { kind: "ok", thread: "t-1", name: "o", alias_scope: "local" },
  thread_set_model: {
    kind: "ok",
    thread: "t-1",
    model,
    model_switch: "applied",
    in_effect: { model, thinking_level: "low" },
  },
  thread_set_reasoning: { kind: "ok", thread: "t-1", level: "low", scope: "session" },
  thread_archive: { ...row, archived: true },
  thread_unload: { ...row, state: "inactive" },
  harnesses: { kind: "ok", device: "local", harnesses: [], rejected: [] },
  devices: { kind: "ok", transport: "relay", devices: [] },
} satisfies Record<Exclude<ReceiptOperation, "thread_list" | "thread_read">, ThreadToolAnswer>

for (const [operation, answer] of Object.entries(answers)) {
  test(`#given short input strings #when ${operation} replays #then closed fields and guidance survive`, () => {
    for (const input of [{ idempotency_key: "k" }, { idempotency_key: "o" }, { thread: "o", prompt: "w", name: "o" }]) {
      const record = JSON.parse(JSON.stringify(encodeResult(operation, answer, input)))
      expect(record.kind).toBe("ok")
      expect<ThreadToolAnswer>(decodeResult(record, input)).toEqual(answer)
    }
  })
}

test("#given colliding path spellings #when a rename replays #then each reference selects its own input without storing the text", () => {
  const input = { "a.b": "flat-canary", a: { b: "nested-canary" } }
  const answer = { kind: "ok", thread: "t-1", name: input["a.b"], alias: input.a.b } as const
  const stored = JSON.stringify(encodeResult("thread_rename", answer, input))
  expect(stored).not.toContain("canary")
  expect(decodeResult(JSON.parse(stored), input)).toEqual(answer)
})

describe("a queued prompt's guidance in a create's receipt (#14951)", () => {
  test("#given a create whose prompt waits on its thread's wake #when its receipt is replayed #then the guidance is present, byte-equal to the first answer, and the record holds its template, not the sentence", () => {
    const first = createAnswer(QUEUED)
    const record = encodeResult("thread_create", first, INPUT)

    expect(JSON.stringify(record)).not.toContain("runs when")
    const again = decodeResult(record, INPUT) as { prompt?: { next_action?: string } }
    const sentence = (first as unknown as { prompt: { next_action: string } }).prompt.next_action
    expect(again.prompt?.next_action).toBe(sentence)
    expect(again as unknown).toEqual(first)
  })

  test("#given the kind function reports a delivery other than queued #when the receipt is replayed #then the guidance is not the sentence about the thread waking", () => {
    const record = encodeResult("thread_create", createAnswer(QUEUED), INPUT) as {
      prompt: { delivery: Record<string, unknown> }
    }
    // The kind function answers the recorded kind today; slice D1 (#14941) makes it ask the holder, which can report the
    // prompt started since the first answer.
    record.prompt.delivery = { kind: "new_turn", turn_id: "turn-b" }

    const again = decodeResult(record, INPUT) as { prompt?: { next_action?: string } }
    expect(again.prompt).toMatchObject({ delivery: { kind: "new_turn" } })
    expect(again.prompt?.next_action ?? "").not.toContain("runs when dur-on-b wakes")
  })
})
