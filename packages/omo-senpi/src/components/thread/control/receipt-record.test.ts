import { describe, expect, test } from "bun:test"

import type { ThreadToolAnswer, ThreadToolResult } from "../contracts"
import { threadLink } from "../thread-link"
import { currentResult, openedResult, threadRow } from "../tools/thread-row"
import { interruptOver } from "./interrupt"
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

test("#given a create with a short name and prompt #when replayed #then openedResult retains all host capabilities", () => {
  const input = { name: "d", prompt: "s", idempotency_key: "o" }
  const first = openedResult(
    {
      ...row,
      name: input.name,
      thread_id: row.thread,
      link: threadLink(row.thread, input.name),
      surface: "daemon",
      controls: ["send", "read", "rename", "set_model", "set_reasoning", "interrupt", "close"],
    },
    false,
  )
  const stored = JSON.stringify(encodeResult("thread_create", first, input))
  expect(currentResult(decodeResult(JSON.parse(stored), input))).toEqual(first)
})

test("#given an archive by short name #when the stored row replays #then it keeps the surface and every control", () => {
  const input = { thread: "o", idempotency_key: "k" }
  const first = {
    kind: "ok",
    archived: true,
    ...threadRow({
      ...row,
      thread_id: row.thread,
      state: "archived",
      surface: "desktop",
      controls: ["read", "close"],
      liveness: { kind: "not_running", evidence: "holder_confirmed" },
    }),
  } as const
  const stored = JSON.stringify(encodeResult("thread_archive", first, input))
  expect(currentResult(decodeResult(JSON.parse(stored), input))).toEqual(first)
})

test("#given a short thread address #when an interrupt replays #then both stopped and failed jobs keep their type and identity", async () => {
  const outcome = await interruptOver(
    async () => ({
      interrupted: true,
      background: {
        stopped: [{ kind: "bash", id: "job-a" }],
        failed: [{ kind: "bash", id: "job-b", reason: "timeout" }],
      },
    }),
    undefined,
  )
  const first = { kind: "ok", thread: "t-1", ...outcome } as const
  for (const thread of ["a", "b", "bash"]) {
    const input = { thread, idempotency_key: "k" }
    const stored = JSON.stringify(encodeResult("thread_interrupt", first, input))
    if (thread === "bash") expect(stored).not.toContain('"bash"')
    expect(currentResult(decodeResult(JSON.parse(stored), input))).toEqual(first)
  }
})

test("#given an interrupt job with a free-form failure reason #when recorded #then it never stores the input as a closed reason", async () => {
  const input = { thread: "interrupt-canary", idempotency_key: "k" }
  const outcome = await interruptOver(
    async () => ({
      interrupted: true,
      background: {
        failed: [{ id: "job-1", kind: "bash", reason: `could not stop ${input.thread}` }],
      },
    }),
    undefined,
  )
  const first = { kind: "ok", thread: "t-1", ...outcome } as const
  const stored = JSON.stringify(encodeResult("thread_interrupt", first, input))
  expect(stored).not.toContain(input.thread)
  expect(decodeResult(JSON.parse(stored), input)).toMatchObject({
    background: { status: "stopped", failed: [{ id: "job-1", kind: "bash", reason: "unknown" }] },
  })
})
const model = { provider: "provider", id: "model" }
const answers = {
  thread_close: { kind: "ok", thread: "t-1", closed: true, reason: "closed", dropped_deliveries: ["job-1"] },
  thread_create: createAnswer(QUEUED),
  thread_send: { ...row, delivery, deduplicated: false, effective_mode: "follow_up" },
  thread_handoff: { ...row, delivery, deduplicated: false, resolved_by: "exact_name" },
  thread_interrupt: { kind: "ok", thread: "t-1", interrupted: true, background: { status: "not_supported" } },
  thread_restart: {
    kind: "ok",
    thread: "t-1",
    restarted: true,
    previous_engine_version: "2026.11.19-3",
    engine_version: "2026.12.9",
    installed_version: "2026.12.9",
  },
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
