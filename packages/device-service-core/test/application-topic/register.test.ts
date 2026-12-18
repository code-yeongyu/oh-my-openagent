import { afterEach, describe, expect, test } from "bun:test"
import { appendFileSync, existsSync, mkdirSync, renameSync, writeFileSync } from "node:fs"
import { dirname, join } from "node:path"
import {
  type ApplicationTopicMessage,
  type ApplicationTopicRegistration,
  applicationTopicInboxPath,
  registerApplicationTopic,
} from "../../src/application-topic/index.ts"
import { inboxLine, stateDirFixture, within } from "./topic-test-support.ts"

// Each reader follows the service-owned inbox from its own resume seq, including lines appended while it runs.

const dirs = stateDirFixture()
const open: ApplicationTopicRegistration[] = []
afterEach(async () => {
  for (const registration of open.splice(0)) await registration.stop()
  dirs.cleanup()
})

function seeded(stateDir: string, topic: string, lines: string): string {
  const path = applicationTopicInboxPath(stateDir, topic)
  mkdirSync(dirname(path), { recursive: true })
  appendFileSync(path, lines)
  return path
}

function collector(count: number): {
  readonly seen: ApplicationTopicMessage[]
  readonly onMessage: (m: ApplicationTopicMessage) => void
  readonly done: Promise<void>
} {
  const seen: ApplicationTopicMessage[] = []
  let finish = (): void => {}
  const done = new Promise<void>((resolve) => {
    finish = resolve
  })
  return {
    seen,
    onMessage: (message) => {
      seen.push(message)
      if (seen.length === count) finish()
    },
    done,
  }
}

describe("registering an application topic", () => {
  test("#given an inbox with history #when a consumer registers after seq 1 and a line is appended later #then it receives 2, 3 and then 4 in order", async () => {
    const stateDir = dirs.make()
    const path = seeded(
      stateDir,
      "chat",
      inboxLine(1, "chat", "a") + inboxLine(2, "chat", "b") + inboxLine(3, "chat", "c"),
    )
    const got = collector(2)
    const registration = registerApplicationTopic({ stateDir, topic: "chat", afterSeq: 1, onMessage: got.onMessage })
    if (registration.kind !== "registered") throw new Error(`not registered: ${registration.kind}`)
    open.push(registration.registration)
    const fourth = within<ApplicationTopicMessage>(5_000, "seq 4 on the registration", (resolve) => {
      const stopWatching = registration.registration.onMessage((message) => {
        if (message.seq === 4) {
          stopWatching()
          resolve(message)
        }
      })
    })
    await within(
      5_000,
      "the two history messages after seq 1",
      (resolve) => void got.done.then(() => resolve(undefined)),
    )
    appendFileSync(path, inboxLine(4, "chat", "d"))
    expect((await fourth).body).toBe("d")
    expect(got.seen.map((m) => m.seq)).toEqual([2, 3, 4])
    expect(registration.registration.lastSeq()).toBe(4)
  })

  test("#given no inbox yet #when a consumer registers and the service creates the inbox #then the first message arrives", async () => {
    const stateDir = dirs.make()
    const registration = registerApplicationTopic({ stateDir, topic: "fresh", afterSeq: 0, onMessage: () => {} })
    if (registration.kind !== "registered") throw new Error(`not registered: ${registration.kind}`)
    open.push(registration.registration)
    const first = within<ApplicationTopicMessage>(5_000, "the first message of a new inbox", (resolve) =>
      registration.registration.onMessage(resolve),
    )
    seeded(stateDir, "fresh", inboxLine(1, "fresh", { hello: true }))
    expect((await first).body).toEqual({ hello: true })
  })

  test("starting and stopping a reader creates no subscriber state", async () => {
    const stateDir = dirs.make()
    const first = registerApplicationTopic({ stateDir, topic: "chat", afterSeq: 0, onMessage: () => {} })
    if (first.kind !== "registered") throw new Error("first not registered")
    open.push(first.registration)
    const records = join(stateDir, "machine", "topic-registrations")
    expect(existsSync(records)).toBe(false)
    await first.registration.stop()
    expect(existsSync(records)).toBe(false)
  })

  test("a legacy registration naming a live process is ignored and left alone", async () => {
    const stateDir = dirs.make()
    const records = join(stateDir, "machine", "topic-registrations")
    mkdirSync(records, { recursive: true })
    const path = join(records, "chat.json")
    writeFileSync(path, JSON.stringify({ id: "legacy", pid: process.pid }))
    const first = registerApplicationTopic({ stateDir, topic: "chat", afterSeq: 0, onMessage: () => {} })
    if (first.kind !== "registered") throw new Error("first not registered")
    await first.registration.stop()
    expect(await Bun.file(path).json()).toEqual({ id: "legacy", pid: process.pid })
  })

  test("#given a topic outside the service's rule #when it registers #then it is refused invalid_topic and nothing is written", () => {
    const stateDir = dirs.make()
    expect(registerApplicationTopic({ stateDir, topic: "../x", afterSeq: 0, onMessage: () => {} })).toMatchObject({
      kind: "refused",
      code: "invalid_topic",
    })
    expect(existsSync(dirname(applicationTopicInboxPath(stateDir, "x")))).toBe(false)
  })

  test("#given an inbox atomically replaced with a same-size file #when renameSync swaps it #then messages in the new file arrive from offset 0", async () => {
    const stateDir = dirs.make()
    const line1 = inboxLine(1, "rot", "aaaa")
    const line2 = inboxLine(2, "rot", "bbbb")
    expect(Buffer.byteLength(line1)).toBe(Buffer.byteLength(line2))
    const path = seeded(stateDir, "rot", line1)
    const first = collector(1)
    const registration = registerApplicationTopic({ stateDir, topic: "rot", afterSeq: 0, onMessage: first.onMessage })
    if (registration.kind !== "registered") throw new Error(`not registered: ${registration.kind}`)
    open.push(registration.registration)
    await within(5_000, "seq 1 before rotation", (resolve) => void first.done.then(() => resolve(undefined)))

    const second = within<ApplicationTopicMessage>(5_000, "seq 2 after same-size atomic replacement", (resolve) => {
      const stopWatching = registration.registration.onMessage((message) => {
        if (message.seq === 2) {
          stopWatching()
          resolve(message)
        }
      })
    })
    const replacement = `${path}.next`
    writeFileSync(replacement, line2)
    renameSync(replacement, path)

    expect((await second).body).toBe("bbbb")
    expect(registration.registration.lastSeq()).toBe(2)
  })

  test("#given two listeners on a registration #when the first calls stop() during delivery #then remaining listeners do not fire", async () => {
    const stateDir = dirs.make()
    seeded(stateDir, "stoprace", inboxLine(1, "stoprace", "first") + inboxLine(2, "stoprace", "second"))
    const seen: string[] = []
    let handle!: ApplicationTopicRegistration
    const done = new Promise<void>((resolve) => {
      const registered = registerApplicationTopic({
        stateDir,
        topic: "stoprace",
        afterSeq: 0,
        onMessage: (message) => {
          seen.push(`primary:${message.seq}`)
          void handle.stop()
          resolve()
        },
      })
      if (registered.kind !== "registered") throw new Error(`not registered: ${registered.kind}`)
      handle = registered.registration
      open.push(handle)
      handle.onMessage((message) => {
        seen.push(`secondary:${message.seq}`)
      })
    })
    await within(5_000, "primary listener stops registration", (resolve) => void done.then(() => resolve(undefined)))
    await new Promise((resolve) => setTimeout(resolve, 30))
    expect(seen).toEqual(["primary:1"])
  })

  test("#given an idle topic alongside a busy sibling topic #when sibling messages arrive #then the idle topic stays clean and still receives its own later message", async () => {
    const stateDir = dirs.make()
    const idlePath = seeded(stateDir, "idle", inboxLine(1, "idle", "seed"))
    const busyPath = applicationTopicInboxPath(stateDir, "busy")
    const idleSeen: number[] = []
    const idleReg = registerApplicationTopic({
      stateDir,
      topic: "idle",
      afterSeq: 1,
      onMessage: (message) => idleSeen.push(message.seq),
    })
    if (idleReg.kind !== "registered") throw new Error("idle not registered")
    open.push(idleReg.registration)

    const nextIdle = within<ApplicationTopicMessage>(5_000, "seq 2 on idle topic", (resolve) => {
      const stopWatching = idleReg.registration.onMessage((message) => {
        if (message.seq === 2) {
          stopWatching()
          resolve(message)
        }
      })
    })
    for (let i = 1; i <= 50; i += 1) appendFileSync(busyPath, inboxLine(i, "busy", `b-${i}`))
    appendFileSync(idlePath, inboxLine(2, "idle", "after-busy"))
    expect((await nextIdle).body).toBe("after-busy")
    expect(idleSeen).toEqual([2])
  })
})
