import { afterEach, describe, expect, test } from "bun:test"
import { appendFileSync, existsSync, mkdirSync, writeFileSync } from "node:fs"
import { dirname } from "node:path"
import {
  type ApplicationTopicMessage,
  type ApplicationTopicRegistration,
  applicationTopicInboxPath,
  registerApplicationTopic,
} from "../../src/application-topic/index.ts"
import { inboxLine, stateDirFixture, within } from "./topic-test-support.ts"

// #16192: one registration per (state dir, topic) consumes the service-owned inbox: every message after the caller's
// resume seq, in seq order, including lines appended while it runs; a second registrant is refused; stop removes only
// the registration it made. The real file system and fs.watch are the boundary, as on every platform the service runs.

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

  test("#given a live registration #when a second consumer registers the same topic #then it is refused already_registered and the first keeps it", async () => {
    const stateDir = dirs.make()
    const first = registerApplicationTopic({ stateDir, topic: "chat", afterSeq: 0, onMessage: () => {} })
    if (first.kind !== "registered") throw new Error("first not registered")
    open.push(first.registration)
    expect(registerApplicationTopic({ stateDir, topic: "chat", afterSeq: 0, onMessage: () => {} })).toMatchObject({
      kind: "refused",
      code: "already_registered",
    })
    const other = registerApplicationTopic({ stateDir, topic: "other", afterSeq: 0, onMessage: () => {} })
    expect(other.kind).toBe("registered")
    if (other.kind === "registered") open.push(other.registration)
  })

  test("#given a registration #when it stops #then its registration file is gone and the topic registers again", async () => {
    const stateDir = dirs.make()
    const first = registerApplicationTopic({ stateDir, topic: "chat", afterSeq: 0, onMessage: () => {} })
    if (first.kind !== "registered") throw new Error("first not registered")
    await first.registration.stop()
    expect(existsSync(first.registration.registrationPath)).toBe(false)
    const again = registerApplicationTopic({ stateDir, topic: "chat", afterSeq: 0, onMessage: () => {} })
    expect(again.kind).toBe("registered")
    if (again.kind === "registered") open.push(again.registration)
  })

  test("#given its registration file was replaced by another holder #when the first registration stops #then the other holder's file stays", async () => {
    const stateDir = dirs.make()
    const first = registerApplicationTopic({ stateDir, topic: "chat", afterSeq: 0, onMessage: () => {} })
    if (first.kind !== "registered") throw new Error("first not registered")
    writeFileSync(first.registration.registrationPath, JSON.stringify({ id: "someone-else", pid: 1 }))
    await first.registration.stop()
    expect(existsSync(first.registration.registrationPath)).toBe(true)
  })

  test("#given a registration file left by a process that is gone #when a consumer registers #then it takes the topic over", async () => {
    const stateDir = dirs.make()
    const first = registerApplicationTopic({ stateDir, topic: "chat", afterSeq: 0, onMessage: () => {} })
    if (first.kind !== "registered") throw new Error("first not registered")
    const path = first.registration.registrationPath
    await first.registration.stop()
    writeFileSync(path, JSON.stringify({ id: "stale", pid: 2_147_483_646 }))
    const taken = registerApplicationTopic({ stateDir, topic: "chat", afterSeq: 0, onMessage: () => {} })
    expect(taken.kind).toBe("registered")
    if (taken.kind === "registered") open.push(taken.registration)
  })

  test("#given a topic outside the service's rule #when it registers #then it is refused invalid_topic and nothing is written", () => {
    const stateDir = dirs.make()
    expect(registerApplicationTopic({ stateDir, topic: "../x", afterSeq: 0, onMessage: () => {} })).toMatchObject({
      kind: "refused",
      code: "invalid_topic",
    })
    expect(existsSync(dirname(applicationTopicInboxPath(stateDir, "x")))).toBe(false)
  })
})
