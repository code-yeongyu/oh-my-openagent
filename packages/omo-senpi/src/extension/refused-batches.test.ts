import { describe, expect, test } from "bun:test"

import { IdleInjectionCoordinator } from "./idle-injection-coordinator"
import { createRefusedBatches, openWakeTicket } from "./refused-batches"

function named(name: string, reason?: string): Error {
  return Object.assign(new Error(name), { name, ...(reason === undefined ? {} : { reason }) })
}
const LIMIT = named("AccountUsageLimitError")
const CLEARED = named("QueuedDeliveryCleared")

type Send = { readonly ticket: string | undefined; readonly items: readonly string[] }

/** A host that answers each send with the next scripted outcome: an error refuses it, anything else delivers it. */
function world(answers: readonly unknown[], tickets = true) {
  const sends: Send[] = []
  const armed: Array<() => void> = []
  const receipts: string[] = []
  const abandoned: string[] = []
  let opened = 0
  const coordinator = new IdleInjectionCoordinator(async (_message, options) => {
    const answer = answers[Math.min(sends.length, answers.length - 1)]
    sends.push({ ticket: options.ticket, items: options.items.map((item) => item.content) })
    if (answer instanceof Error) throw answer
    return undefined
  })
  const lifecycle = {
    markRunCompleted: () => undefined,
    obligations: {
      open: () => {
        const id = `ticket-${++opened}`
        return { ticket: () => id, close: () => void abandoned.push(id) }
      },
    },
  }
  coordinator.refusedBatches = createRefusedBatches(tickets ? { lifecycle } : {}, (retry) => {
    armed.push(retry)
    return () => void armed.splice(0)
  })
  return {
    coordinator,
    sends,
    receipts,
    abandoned,
    armed,
    enqueue: (name: string) =>
      coordinator.enqueue({
        key: name,
        source: "task-completion",
        content: name,
        onFlushed: () => void receipts.push(`flushed:${name}`),
        onDeliveryFailed: () => void receipts.push(`failed:${name}`),
      }),
    flush: async () => {
      coordinator.flushOnIdle()
      await settled()
    },
    retry: async () => {
      for (const run of armed.splice(0)) run()
      await settled()
    },
  }
}

async function settled(): Promise<void> {
  for (let turn = 0; turn < 12; turn += 1) await Promise.resolve()
}

describe("a batch the engine refuses (#17834)", () => {
  test("#given a refused batch and a later one #when the refused one is retried #then it goes again whole, under its own ticket, and is reported once", async () => {
    const host = world([new Error("boom"), undefined])
    host.enqueue("a")
    host.enqueue("b")
    await host.flush()
    expect(host.receipts).toEqual([])

    host.enqueue("c")
    await host.flush()
    await host.retry()

    expect(host.sends).toEqual([
      { ticket: "ticket-1", items: ["a", "b"] },
      { ticket: "ticket-2", items: ["c"] },
      { ticket: "ticket-1", items: ["a", "b"] },
    ])
    expect(host.receipts.toSorted()).toEqual(["flushed:a", "flushed:b", "flushed:c"])
  })

  test("#given the engine says the ticket's message was already used #when the retry meets that #then the notice counts as delivered", async () => {
    const host = world([LIMIT, named("DeliveryTicketRefused", "consumed")])
    host.enqueue("a")
    await host.flush()
    await host.retry()

    expect(host.receipts).toEqual(["flushed:a"])
    expect(host.armed).toEqual([])
  })

  test("#given every attempt is refused #when the retries are used up #then sending ends and the producer hears it once", async () => {
    const host = world([CLEARED])
    host.enqueue("a")
    await host.flush()
    for (let round = 0; round < 30; round += 1) await host.retry()

    expect(host.sends).toHaveLength(9)
    expect(host.receipts).toEqual(["failed:a"])
    expect(host.abandoned).toEqual(["ticket-1"])
  })

  test.each([
    // The engine queued this one, so it was sent again at once: that send hears whether the queue is cleared.
    ["the engine keeps at a usage limit", LIMIT, "flushed:a", 2],
    ["was cleared from the queue", CLEARED, "failed:a", 1],
    ["met an error nobody knows", new Error("boom"), "failed:a", 1],
  ])(
    "#given a batch that %s #when the session shuts down before the retry #then its producer hears the right end",
    async (_name, error, receipt, sends) => {
      const host = world([error])
      host.enqueue("a")
      await host.flush()

      await host.coordinator.retire()

      expect(host.receipts).toEqual([receipt])
      expect(host.armed).toEqual([])
      expect(host.sends).toHaveLength(sends)
    },
  )

  test("#given an engine without tickets #when a batch is refused #then the producer is told at once, as before", async () => {
    const host = world([LIMIT], false)
    host.enqueue("a")
    await host.flush()

    expect(host.receipts).toEqual(["failed:a"])
    expect(host.sends).toEqual([{ ticket: undefined, items: ["a"] }])
  })

  test("#given a refused batch #when it waits for its retry #then it no longer counts as child work in delivery", async () => {
    const host = world([LIMIT])
    host.enqueue("a")
    await host.flush()

    expect(host.coordinator.childWorkCount()).toBe(0)
  })

  test("#given an engine whose lifecycle is not bound to a session #when a ticket is wanted #then the batch goes without one", () => {
    const lifecycle = {
      markRunCompleted: () => undefined,
      get obligations(): never {
        throw new Error("Extension lifecycle is not bound to a session")
      },
    }

    expect(openWakeTicket({ lifecycle })).toBeUndefined()
    expect(openWakeTicket({})).toBeUndefined()
  })
})
