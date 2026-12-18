import { describe, expect, test } from "bun:test"
import { onEveryThread, onThreads, readThreads, sendToThreads, ThreadListError } from "./index.ts"
import type { PortAnswer, ThreadPort, ThreadReadValue, ThreadSendValue } from "./ports.ts"

function fakeThreads(overrides: Partial<ThreadPort> = {}): ThreadPort & { readonly sent: string[] } {
  const sent: string[] = []
  return {
    sent,
    list: async () => ({
      kind: "ok",
      threads: [
        { thread: "t-1", name: "one" },
        { thread: "t-2", name: "two", machine: "device-b" },
      ],
    }),
    read: async (thread): Promise<PortAnswer<ThreadReadValue>> => ({
      kind: "ok",
      thread,
      items: [{ text: `pong from ${thread}` }],
    }),
    send: async (thread, message): Promise<PortAnswer<ThreadSendValue>> => {
      sent.push(`${thread}:${message}`)
      if (thread === "t-missing")
        return {
          kind: "error",
          error: { code: "not_found", message: "no such thread", next_action: "call thread_list" },
        }
      return { kind: "ok", thread }
    },
    ...overrides,
  }
}

describe("sendToThreads", () => {
  test("#given a target whose send answers an error #when sent #then it is rejected with that error and the others deliver", async () => {
    // given
    const threads = fakeThreads()

    // when
    const batch = await sendToThreads(threads, ["t-1", "t-missing", "t-2"], "status", { all_scope: true })

    // then
    expect(batch.outcomes.map((outcome) => outcome.kind)).toEqual(["fulfilled", "rejected", "fulfilled"])
    expect(batch.rejected[0]?.error).toEqual({
      code: "not_found",
      message: "no such thread",
      next_action: "call thread_list",
    })
    expect(threads.sent).toEqual(["t-1:status", "t-missing:status", "t-2:status"])
  })

  test("#given steer and deadline send options #when sent #then expected_turn_id and all contract options are forwarded", async () => {
    // given
    const seen: unknown[] = []
    const threads = fakeThreads({
      send: async (thread, message, options) => {
        seen.push({ thread, message, options })
        return { kind: "ok", thread }
      },
    })

    // when
    const batch = await sendToThreads(threads, ["t-1"], "steer now", {
      delivery: "steer",
      expected_turn_id: "turn-42",
      deadline_ms: 15_000,
      summary: "urgent steer",
      idempotency_key: "key-1",
      collapse_key: "alert-1",
      all_scope: true,
    })

    // then
    expect(batch.ok).toBe(true)
    expect(seen).toEqual([
      {
        thread: "t-1",
        message: "steer now",
        options: {
          delivery: "steer",
          expected_turn_id: "turn-42",
          deadline_ms: 15_000,
          summary: "urgent steer",
          idempotency_key: "key-1",
          collapse_key: "alert-1",
          all_scope: true,
        },
      },
    ])
  })
})

describe("onThreads", () => {
  test("#given a callback that throws for one thread #when run with a concurrency cap #then that thread is rejected and order holds", async () => {
    // given
    let inFlight = 0
    let peak = 0
    const op = async (thread: string): Promise<PortAnswer<{ readonly thread: string }>> => {
      inFlight += 1
      peak = Math.max(peak, inFlight)
      await Promise.resolve()
      inFlight -= 1
      if (thread === "b") throw new TypeError("bad callback")
      return { kind: "ok", thread }
    }

    // when
    const batch = await onThreads(["a", "b", "c", "d"], op, { concurrency: 2 })

    // then
    expect(batch.outcomes.map((outcome) => [outcome.target, outcome.kind])).toEqual([
      ["a", "fulfilled"],
      ["b", "rejected"],
      ["c", "fulfilled"],
      ["d", "fulfilled"],
    ])
    expect(batch.rejected[0]?.error.code).toBe("callback_failed")
    expect(peak).toBe(2)
  })
})

describe("readThreads", () => {
  test("#given two threads #when read #then each answer is fulfilled with its items", async () => {
    // when
    const batch = await readThreads(fakeThreads(), ["t-1", "t-2"], { wait_ms: 1000 })

    // then
    expect(batch.ok).toBe(true)
    expect(batch.fulfilled.map((outcome) => outcome.value.items)).toEqual([
      [{ text: "pong from t-1" }],
      [{ text: "pong from t-2" }],
    ])
  })

  test("#given paging and deadline read options #when read #then all contract options are forwarded", async () => {
    // given
    const seen: unknown[] = []
    const threads = fakeThreads({
      read: async (thread, options) => {
        seen.push({ thread, options })
        return { kind: "ok", thread, items: [] }
      },
    })

    // when
    const batch = await readThreads(threads, ["t-1"], {
      deadline_ms: 10_000,
      cursor: "cur-1",
      max_bytes: 4096,
      limit: 20,
      from_start: true,
      wait_ms: 5000,
      all_scope: true,
      idempotency_key: "r-1",
    })

    // then
    expect(batch.ok).toBe(true)
    expect(seen).toEqual([
      {
        thread: "t-1",
        options: {
          deadline_ms: 10_000,
          cursor: "cur-1",
          max_bytes: 4096,
          limit: 20,
          from_start: true,
          wait_ms: 5000,
          all_scope: true,
          idempotency_key: "r-1",
        },
      },
    ])
  })
})

describe("onEveryThread", () => {
  test("#given a listed account #when run #then the op runs once per row with the row as target", async () => {
    // when
    const batch = await onEveryThread(fakeThreads(), async (row) => ({ kind: "ok", name: row.name }))

    // then
    expect(batch.fulfilled.map((outcome) => [outcome.target.thread, outcome.value.name])).toEqual([
      ["t-1", "one"],
      ["t-2", "two"],
    ])
  })

  test("#given a list that fails #when run #then it rejects with the list's code and details and nothing runs", async () => {
    // given
    const details = { reason: "device_unanswered", device: "device-b" }
    const threads = fakeThreads({
      list: async () => ({
        kind: "error",
        error: { code: "device_unavailable", message: "down", next_action: "retry later", details },
      }),
    })
    let ran = 0

    // when
    let caught: unknown
    try {
      await onEveryThread(threads, async () => {
        ran += 1
        return { kind: "ok" }
      })
    } catch (error) {
      caught = error
    }

    // then
    expect(caught).toBeInstanceOf(ThreadListError)
    expect((caught as ThreadListError).code).toBe("device_unavailable")
    expect((caught as ThreadListError).details).toEqual(details)
    expect(ran).toBe(0)
  })
})
