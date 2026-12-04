import { describe, expect, test } from "bun:test"
import { type ApplicationTopicPort, sendApplicationTopicMessage } from "../../src/application-topic/index.ts"
import { LocalApiError } from "../../src/index.ts"
import type { RequestParams } from "../../src/local-api/client-connection.ts"
import type { LocalEvent, RequestType, ResponseData } from "../../src/local-api/protocol.ts"
import { validateResponse } from "../../src/local-api/validate.ts"

// #16192: one application topic message goes out as the device service's own mesh.message op in a machine.batch on the
// local API connection, and its op result comes back typed: accepted with its seq, refused (never appended), or
// uncertain (it may have been appended). The fake port stands in for the service at the connection boundary.

type Batch = {
  readonly device: string
  readonly ops: readonly { readonly op_id: string; readonly op: string; readonly args: unknown }[]
}
type Answer = (batch: Batch, emit: (event: LocalEvent) => void) => void

const isOp = (op: unknown): op is Batch["ops"][number] =>
  typeof op === "object" &&
  op !== null &&
  typeof Reflect.get(op, "op_id") === "string" &&
  typeof Reflect.get(op, "op") === "string"
const isBatch = (sent: unknown): sent is Batch => {
  if (typeof sent !== "object" || sent === null) return false
  const ops: unknown = Reflect.get(sent, "ops")
  return typeof Reflect.get(sent, "device") === "string" && Array.isArray(ops) && ops.every(isOp)
}

function fakePort(answer: Answer): {
  readonly port: ApplicationTopicPort
  readonly batches: Batch[]
  readonly isClosed: () => boolean
} {
  const listeners = new Set<(event: LocalEvent) => void>()
  const batches: Batch[] = []
  let closed = false
  let closeConnection = (): void => {}
  const port: ApplicationTopicPort = {
    request: async <T extends RequestType>(type: T, params: RequestParams<T>): Promise<ResponseData[T]> => {
      const sent: unknown = JSON.parse(JSON.stringify(params))
      if (type !== "machine.batch" || !isBatch(sent)) throw new Error(`unexpected request ${type}`)
      const batch = sent
      batches.push(batch)
      queueMicrotask(() =>
        answer(batch, (event) => {
          for (const listener of listeners) listener(event)
        }),
      )
      const data: ResponseData["machine.batch"] = { batch_id: "YmF0Y2gtaWQtMDAwMDAwMQ" }
      const decoded = validateResponse({ id: "r", type: "response", ok: true, data }, type)
      if (!decoded.ok) throw new Error("the fake answer did not decode")
      return decoded.data
    },
    onEvent: (listener) => {
      listeners.add(listener)
      return () => listeners.delete(listener)
    },
    close: () => {
      closed = true
      closeConnection()
    },
    closed: new Promise<void>((resolve) => {
      closeConnection = resolve
    }),
  }
  return { port, batches, isClosed: () => closed }
}

const result = (opId: string, response: Record<string, unknown>): LocalEvent => ({
  type: "event",
  kind: "machine.op_result",
  op_id: opId,
  response: JSON.parse(JSON.stringify(response)),
})
const firstOp = (batch: Batch): string => batch.ops[0]?.op_id ?? "missing"

const send = (port: ApplicationTopicPort, topic = "chat") =>
  sendApplicationTopicMessage(
    { device: "dev-peer", topic, body: { text: "hi" } },
    { version: "5.1.92", connect: async () => port },
  )

describe("sending an application topic message", () => {
  test("#given the target appends it #when it is sent #then one mesh.message op carries topic and body and the answer is accepted with the seq", async () => {
    const fake = fakePort((batch, emit) =>
      emit(
        result(firstOp(batch), {
          state: "applied",
          response: { accepted: true, seq: 7, inboxPath: "/remote/inbox/chat.jsonl" },
        }),
      ),
    )
    expect(await send(fake.port)).toEqual({ kind: "accepted", seq: 7, inboxPath: "/remote/inbox/chat.jsonl" })
    expect(fake.batches).toHaveLength(1)
    expect(fake.batches[0]?.device).toBe("dev-peer")
    expect(fake.batches[0]?.ops.map((op) => [op.op, op.args])).toEqual([
      ["mesh.message", { topic: "chat", body: { text: "hi" } }],
    ])
    expect(firstOp(fake.batches[0] ?? { device: "", ops: [] })).toMatch(/^[A-Za-z0-9_-]{22}$/)
    expect(fake.isClosed()).toBe(true)
  })

  test("#given a topic outside the service's rule #when it is sent #then it is refused invalid_topic and nothing is connected", async () => {
    let connected = false
    const answer = await sendApplicationTopicMessage(
      { device: "dev-peer", topic: "../escape", body: "x" },
      {
        version: "5.1.92",
        connect: async () => {
          connected = true
          return fakePort(() => {}).port
        },
      },
    )
    expect(answer).toMatchObject({ kind: "refused", code: "invalid_topic" })
    expect(connected).toBe(false)
  })

  test("#given the target refuses the op #when it is sent #then the answer is refused with the device's code", async () => {
    const fake = fakePort((batch, emit) =>
      emit(result(firstOp(batch), { state: "refused", error: { code: "inbox_unavailable", message: "no inbox" } })),
    )
    expect(await send(fake.port)).toEqual({ kind: "refused", code: "inbox_unavailable", reason: "no inbox" })
  })

  test("#given the op timed out uncertainly #when it is sent #then the answer is uncertain, never a retryable refusal", async () => {
    const fake = fakePort((batch, emit) =>
      emit(
        result(firstOp(batch), { state: "timed_out", error: { code: "timeout", message: "late", uncertain: true } }),
      ),
    )
    expect(await send(fake.port)).toMatchObject({ kind: "uncertain" })
  })

  test("#given the service refuses the batch #when it is sent #then the answer is refused with the local API code", async () => {
    const fake = fakePort(() => {})
    const port: ApplicationTopicPort = {
      ...fake.port,
      request: async () => {
        throw new LocalApiError("peer_not_found", "no such device")
      },
    }
    expect(await send(port)).toMatchObject({ kind: "refused", code: "peer_not_found" })
  })

  test("#given the connection closes before a result #when it is sent #then the answer is uncertain", async () => {
    const fake = fakePort(() => fake.port.close())
    expect(await send(fake.port)).toMatchObject({ kind: "uncertain" })
  })
})
