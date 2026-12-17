import { afterEach, describe, expect, test } from "bun:test"
import { existsSync, mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { defaultWorld, PEER } from "../../../../../device-service-core/test/local-api/conformance/world.ts"
import { createDeviceConnection } from "../../remote/device-connection"
import { createTopics } from "./core"
import type { TopicMessage } from "./core"
import { closeClients, failureOf, fakeClock, startOwner } from "../../remote/testing/fake-service"

const opened: { close: () => void }[] = []
const topicsOn = (stateDir: string) => {
  const connection = createDeviceConnection({ version: "5.1.70", stateDir, timers: fakeClock() })
  const topics = createTopics(connection, { version: "5.1.70", stateDir })
  opened.push({ close: () => (topics.close(), connection.close()) })
  return topics
}

// #16192: application topics over a person's remote client, the one core the SDK root and `omo remote topic` call. The
// device service is the conformance owner over the real local API connection: a send resolves the device on its roster
// and runs mesh.message, which the owner appends to the topic's inbox in its state dir as the target's service would; a
// subscription proves the service, then consumes that inbox.

const scratch: string[] = []
const owner0 = (): string => {
  const dir = mkdtempSync(join(tmpdir(), "topics-"))
  scratch.push(dir)
  return dir
}
afterEach(async () => {
  for (const one of opened.splice(0)) one.close()
  await closeClients()
  for (const dir of scratch.splice(0)) rmSync(dir, { recursive: true, force: true })
})

const machineWorld = (result?: Record<string, unknown>) => ({
  ...defaultWorld(),
  machine: { devices: [PEER], ...(result === undefined ? {} : { result: JSON.parse(JSON.stringify(result)) }) },
})

const valueOf = <T>(outcome: { readonly kind: "ok"; readonly value: T } | { readonly kind: "error" }): T => {
  if (outcome.kind !== "ok") throw new Error(`expected a value, got ${JSON.stringify(outcome)}`)
  return outcome.value
}

const next = async (events: AsyncIterable<TopicMessage>, what: string): Promise<TopicMessage> => {
  const iterator = events[Symbol.asyncIterator]()
  let timer: ReturnType<typeof setTimeout> | undefined
  const bound = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new Error(`waited 5000 ms for ${what}, it never arrived`)), 5_000)
  })
  try {
    const result = await Promise.race([iterator.next(), bound])
    if (result.done === true) throw new Error(`the stream ended before ${what}`)
    return result.value
  } finally {
    clearTimeout(timer)
  }
}

describe("service.topics", () => {
  test("#given a person #when it sends to a device by its name and subscribes to the topic #then the message is appended as seq 1 and arrives with the sender's device", async () => {
    const owner = await startOwner(machineWorld())
    const client = topicsOn(owner.stateDir)
    const subscription = valueOf(await client.subscribe({ topic: "chat" }))
    const arrived = next(subscription.events, "the sent message")
    expect(valueOf(await client.send({ device: "Studio", topic: "chat", body: { text: "hi" } }))).toEqual({
      device: PEER,
      topic: "chat",
      seq: 1,
    })
    expect(await arrived).toMatchObject({
      seq: 1,
      topic: "chat",
      principal: { kind: "remote-device", id: PEER },
      body: { text: "hi" },
    })
    expect(subscription.lastSeq()).toBe(1)
    subscription.events.stop()
  })

  test("#given a topic outside the service's rule #when a person sends or subscribes #then invalid_arguments naming invalid_topic, and nothing is sent", async () => {
    const owner = await startOwner(machineWorld())
    const client = topicsOn(owner.stateDir)
    expect(failureOf(await client.send({ device: PEER, topic: "../x", body: 1 }))).toMatchObject({
      code: "invalid_arguments",
      details: { topic_code: "invalid_topic" },
    })
    expect(failureOf(await client.subscribe({ topic: "../x" }))).toMatchObject({
      code: "invalid_arguments",
      details: { topic_code: "invalid_topic" },
    })
    expect(owner.state.log).not.toContain("machine.batch")
  })

  test("#given a device the roster does not name #when a person sends #then not_found and nothing is sent", async () => {
    const owner = await startOwner(machineWorld())
    const client = topicsOn(owner.stateDir)
    expect(failureOf(await client.send({ device: "nowhere", topic: "chat", body: 1 })).code).toBe("not_found")
    expect(owner.state.log).not.toContain("machine.batch")
  })

  test("#given the target refuses the op #when a person sends #then the refusal keeps the device's code and is not uncertain", async () => {
    const owner = await startOwner(
      machineWorld({ state: "refused", error: { code: "inbox_unavailable", message: "no inbox" } }),
    )
    const client = topicsOn(owner.stateDir)
    const failure = failureOf(await client.send({ device: PEER, topic: "chat", body: 1 }))
    expect(failure).toMatchObject({ code: "host_error", details: { topic_code: "inbox_unavailable" } })
    expect(failure.uncertain).toBeUndefined()
  })

  test("#given the op timed out uncertainly #when a person sends #then unconfirmed and uncertain", async () => {
    const owner = await startOwner(
      machineWorld({ state: "timed_out", error: { code: "timeout", message: "late", uncertain: true } }),
    )
    const client = topicsOn(owner.stateDir)
    expect(failureOf(await client.send({ device: PEER, topic: "chat", body: 1 }))).toMatchObject({
      code: "unconfirmed",
      uncertain: true,
    })
  })

  test("each subscription reads independently from its own afterSeq and stopping one leaves the other live", async () => {
    const owner = await startOwner(machineWorld())
    const client = topicsOn(owner.stateDir)
    const peer = topicsOn(owner.stateDir)
    const send = (body: number) => client.send({ device: PEER, topic: "chat", body })
    valueOf(await send(1))
    const first = valueOf(await client.subscribe({ topic: "chat", afterSeq: 0 }))
    const second = valueOf(await peer.subscribe({ topic: "chat", afterSeq: 1 }))
    expect((await next(first.events, "first subscriber's history")).seq).toBe(1)
    valueOf(await send(2))
    const both = await Promise.all([next(first.events, "first live event"), next(second.events, "second live event")])
    expect(both.map((message) => message.seq)).toEqual([2, 2])
    first.events.stop()
    valueOf(await send(3))
    expect((await next(second.events, "after first stopped")).seq).toBe(3)
    expect([first.lastSeq(), second.lastSeq()]).toEqual([2, 3])
  })

  test("#given no device service runs here #when a person subscribes #then device_unavailable and nothing is registered", async () => {
    const stateDir = join(owner0(), "no-service")
    const client = topicsOn(stateDir)
    expect(failureOf(await client.subscribe({ topic: "chat" })).code).toBe("device_unavailable")
    expect(existsSync(join(stateDir, "machine", "topic-registrations"))).toBe(false)
  })

  test("#given a subscription #when the topics close #then the subscription's stream ends", async () => {
    const owner = await startOwner(machineWorld())
    const client = topicsOn(owner.stateDir)
    const subscription = valueOf(await client.subscribe({ topic: "chat" }))
    const iterator = subscription.events[Symbol.asyncIterator]()
    const ended = iterator.next()
    client.close()
    expect(await ended).toEqual({ done: true, value: undefined })
  })
})
