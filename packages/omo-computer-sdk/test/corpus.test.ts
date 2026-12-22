import { beforeAll, expect, test } from "vitest"

import { type ComputerEngine, createComputerSdk } from "../src/index.ts"
import { corpus } from "./corpus.ts"
import { fakeEngine } from "./fake-engine.ts"
import { buildEngine, isRunning, realEngine } from "./real-engine.ts"

let binary = ""
beforeAll(() => {
  binary = buildEngine()
}, 600_000)

interface Subject {
  readonly engine: ComputerEngine
  delivered(): Promise<readonly string[]>
  audited(): Promise<readonly string[]>
}

async function replay({ engine, delivered, audited }: Subject) {
  const sdk = createComputerSdk(engine)
  const auditIds: string[] = []
  for (const { name, steps, expected } of corpus) {
    const before = (await delivered()).length
    const cell = await sdk.batch(name, steps).then(
      (result) => ({ ...result, failure: null }),
      (error) => ({
        ...error,
        failure: {
          step: error.step,
          code: error.code,
          reason: error.reason,
          observed: Number.isSafeInteger(error.observation?.generation),
        },
      }),
    )
    expect(cell.failure, name).toEqual(expected.failure)
    expect((await delivered()).slice(before), name).toEqual(expected.delivered)
    expect(cell.reports, name).toHaveLength(expected.reports)
    expect(cell.toolCallId, name).toBe(name)
    auditIds.push(...cell.auditIds)
  }
  expect(auditIds).toEqual(await audited())
  expect(new Set(auditIds).size).toBe(corpus.reduce((sum, { expected }) => sum + expected.reports, 0))
}

test("the corpus holds over the in-memory fake", async () => {
  await replay(fakeEngine())
})

test("the corpus holds over the engine process, which is gone after close", async () => {
  const subject = await realEngine(binary)
  try {
    await replay(subject)
    expect(isRunning(subject.engine.pid)).toBe(true)
    await subject.engine.close()
    expect(isRunning(subject.engine.pid)).toBe(false)
  } finally {
    await subject.dispose()
  }
})

test("concurrent chains keep their order and own their audit IDs", async () => {
  const subject = await realEngine(binary)
  try {
    const sdk = createComputerSdk(subject.engine)
    const chains = ["a", "b", "c"].map((id) =>
      sdk.chain(
        id,
        [1, 2].map((n) => ({ method: "typeText", params: { target: "101", text: `${id}${n}` } })),
      ),
    )
    const [a, b, c] = await Promise.all(chains)
    const order = (await subject.delivered()).map((text) => text.replace("text ", ""))
    const ids = await subject.audited()
    for (const [name, { auditIds }] of Object.entries({ a, b, c })) {
      expect(auditIds).toEqual([ids[order.indexOf(`${name}1`)], ids[order.indexOf(`${name}2`)]])
    }
    expect(order.toSorted()).toEqual(["a1", "a2", "b1", "b2", "c1", "c2"])
  } finally {
    await subject.dispose()
  }
})

test("requests that wait together are sent in the order they were made", async () => {
  const subject = await realEngine(binary)
  try {
    const texts = ["one", "two", "three", "four"]
    const replies = await Promise.all(
      texts.map((text) => subject.engine.request({ method: "typeText", params: { target: "101", text } })),
    )
    expect(await subject.delivered()).toEqual(texts.map((text) => `text ${text}`))
    const auditIds = replies.flatMap((reply) => (reply && "auditIds" in reply ? reply.auditIds : []))
    expect(auditIds).toEqual(await subject.audited())
  } finally {
    await subject.dispose()
  }
})

test("cancelling keeps the sent call's receipt and never sends the queued one", async () => {
  const subject = await realEngine(binary, { heldUntilCancel: '"running"', cancelGraceMs: 30_000 })
  try {
    const type = (text: string) => [{ method: "typeText", params: { target: "101", text } }] as const
    const sdk = createComputerSdk(subject.engine)
    const running = new AbortController()
    const queued = new AbortController()
    const calls = Promise.allSettled([
      sdk.chain("running", type("running"), running.signal),
      sdk.chain("queued", type("queued"), queued.signal),
      sdk.chain("next", type("next")),
    ])
    queued.abort()
    running.abort()
    const [sent, unsent, next] = await calls
    const ids = await subject.audited()
    expect(await subject.delivered()).toEqual(["text running", "text next"])
    expect(sent).toMatchObject({
      status: "rejected",
      reason: { code: "COMPUTER_CANCELLED", disposition: { retry: "unsafe" }, auditIds: [ids[0]] },
    })
    expect(unsent).toMatchObject({
      status: "rejected",
      reason: { code: "COMPUTER_CANCELLED", disposition: { delivery: "not_delivered", retry: "safe" }, auditIds: [] },
    })
    expect(next).toMatchObject({ status: "fulfilled", value: { auditIds: [ids[1]] } })
  } finally {
    await subject.dispose()
  }
})

test("the engine takes a request of exactly its limit and never sees one byte more", async () => {
  const subject = await realEngine(binary)
  try {
    const type = (text: string) => ({ method: "typeText", params: { target: "101", text } }) as const
    // The handshake used IDs 1 to 3.
    const envelope = JSON.stringify({ jsonrpc: "2.0", id: 4, ...type("") }).length
    const largest = "x".repeat(1024 * 1024 - envelope)
    const reply = await subject.engine.request(type(largest))
    expect(reply).toMatchObject({ delivered: { count: largest.length, of: largest.length } })
    await expect(subject.engine.request(type(`${largest}x`))).rejects.toMatchObject({
      code: "COMPUTER_REQUEST_TOO_LARGE",
      disposition: { delivery: "not_delivered", retry: "safe" },
    })
    await subject.engine.request(type("still open"))
    expect((await subject.delivered()).at(-1)).toBe("text still open")
    expect(await subject.audited()).toHaveLength(2)
  } finally {
    await subject.dispose()
  }
})

test("a start with another stop chord than the user's is refused", async () => {
  await expect(realEngine(binary, { stopPath: { chord: "ctrl+alt+x" } })).rejects.toMatchObject({
    code: "ControlRequired",
    reason: "tampered",
  })
})

test.each([
  ["the host armed none", { stopPath: undefined }],
  ["the consent names no stop chord", { extra: { consent: {} } }],
])("an engine without a stop path serves reads and refuses input: %s", async (_why, options) => {
  const subject = await realEngine(binary, options)
  try {
    await expect(subject.engine.request({ method: "displays", params: {} })).resolves.toHaveLength(2)
    const input = subject.engine.request({ method: "typeText", params: { target: "101", text: "no" } })
    await expect(input).rejects.toMatchObject({ name: "EngineRefusal" })
    expect(await subject.delivered()).toEqual([])
  } finally {
    await subject.dispose()
  }
})
