import { afterEach, describe, expect, test } from "bun:test"

import {
  attributeMap,
  capture,
  createSpoolRoot,
  decodeLogs,
  logRecordsOf,
  makeTransport,
  recordingFetch,
  spoolNames,
} from "./otlp-test-support"
import { TelemetryDeliveryError } from "./telemetry-delivery-error"

const roots: (() => void)[] = []
afterEach(() => {
  for (const cleanup of roots.splice(0)) cleanup()
})

function root(): string {
  const created = createSpoolRoot("telemetry-core-key-ack-")
  roots.push(created.cleanup)
  return created.dir
}

const seqsOf = (body: Uint8Array): unknown[] =>
  logRecordsOf(decodeLogs(body)).map((record) => attributeMap(record.attributes)["omo.seq"])

describe("an ingest key provider", () => {
  test("#given no key yet #when flushes run #then nothing is sent and the records stay spooled until a key exists", async () => {
    // given: registration is down (the provider has no key) for the first two flushes
    const dir = root()
    const { calls, fetch } = recordingFetch()
    let key: string | null = null
    let asked = 0
    const transport = makeTransport(dir, {
      fetch,
      ingestKey: async () => {
        asked += 1
        return key
      },
    })

    // when
    for (let seq = 0; seq < 3; seq += 1) capture(transport, "feature_used", { seq })
    await transport.flush()
    await transport.flush()

    // then: asked once per flush, nothing sent, the batches kept
    expect(asked).toBe(2)
    expect(calls).toEqual([])
    expect(spoolNames(dir).length).toBeGreaterThan(0)

    // when registration comes back
    key = "late-key"
    await transport.flush()

    // then every record goes out under that key and the spool empties
    expect(calls.map((call) => call.headers["x-omo-ingest-key"])).toEqual(["late-key"])
    expect(calls.flatMap((call) => seqsOf(call.body))).toEqual([0, 1, 2])
    expect(spoolNames(dir)).toEqual([])
    await transport.shutdown()
  }, 30_000)
})

describe("the acknowledged capture", () => {
  test("#given the collector answers 2xx #when captureImmediate runs #then it resolves after the record is sent and leaves no file", async () => {
    // given
    const dir = root()
    const { calls, fetch } = recordingFetch()
    const transport = makeTransport(dir, { fetch })

    // when
    await transport.captureImmediate({ distinctId: "unused", event: "session_summary", properties: { seq: 7 } })

    // then
    expect(calls.flatMap((call) => seqsOf(call.body))).toEqual([7])
    expect(spoolNames(dir)).toEqual([])
    await transport.shutdown()
  }, 30_000)

  test("#given the collector refuses the request (400) #when captureImmediate runs #then it rejects as permanent", async () => {
    // given
    const dir = root()
    const { fetch } = recordingFetch(() => new Response(null, { status: 400 }))
    const transport = makeTransport(dir, { fetch })

    // when
    const outcome = await transport
      .captureImmediate({ distinctId: "unused", event: "session_summary", properties: { seq: 1 } })
      .then(
        () => "resolved",
        (error: unknown) => error,
      )

    // then
    expect(TelemetryDeliveryError.isPermanent(outcome)).toBe(true)
    await transport.shutdown()
  }, 30_000)

  test("#given the collector stays unavailable #when captureImmediate runs #then it rejects as retryable and a later flush still delivers the record", async () => {
    // given: every attempt answers 503 until the collector recovers
    const dir = root()
    let up = false
    const { calls, fetch } = recordingFetch(() => new Response(null, { status: up ? 200 : 503 }))
    const transport = makeTransport(dir, { fetch })

    // when
    const outcome = await transport
      .captureImmediate({ distinctId: "unused", event: "session_summary", properties: { seq: 3 } })
      .then(
        () => "resolved",
        (error: unknown) => error,
      )

    // then: a retryable rejection, and the record is still spooled
    expect(outcome).toBeInstanceOf(Error)
    expect(TelemetryDeliveryError.isPermanent(outcome)).toBe(false)
    expect(spoolNames(dir).length).toBeGreaterThan(0)

    // when the collector recovers
    up = true
    const before = calls.length
    await transport.flush()

    // then the regular pump delivers the same record
    expect(calls.slice(before).flatMap((call) => seqsOf(call.body))).toEqual([3])
    expect(spoolNames(dir)).toEqual([])
    await transport.shutdown()
  }, 30_000)
})
