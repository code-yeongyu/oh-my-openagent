import { afterEach, describe, expect, test } from "bun:test"
import { appendFileSync, mkdirSync } from "node:fs"
import { join } from "node:path"
import {
  applicationTopicInboxPath,
  isApplicationTopic,
  readApplicationTopicInbox,
} from "../../src/application-topic/index.ts"
import { inboxLine, stateDirFixture } from "./topic-test-support.ts"

// #16192: the inbox file the device service appends for mesh.message is read as typed, ordered messages, complete lines
// only, from a byte offset, so a consumer resumes without re-reading what it already took.

const dirs = stateDirFixture()
afterEach(() => dirs.cleanup())

describe("application topic names and inbox paths", () => {
  test.each([
    ["chat", true],
    ["a.b_c-1", true],
    ["9lives", true],
    ["x".repeat(64), true],
    ["x".repeat(65), false],
    ["", false],
    [".hidden", false],
    ["-dash", false],
    ["../escape", false],
    ["a/b", false],
    ["a\\b", false],
    ["sp ace", false],
  ])("#given the topic %p #when it is checked #then the service's own rule answers %p", (topic, valid) => {
    expect(isApplicationTopic(topic)).toBe(valid)
  })

  test("#given a state dir #when the inbox path is built #then it is the service's machine/inbox/<topic>.jsonl under it", () => {
    expect(applicationTopicInboxPath("/state", "chat")).toBe(join("/state", "machine", "inbox", "chat.jsonl"))
  })
})

describe("reading an application topic inbox", () => {
  test("#given no inbox file yet #when it is read #then there is nothing and the offset stays at the start", () => {
    expect(readApplicationTopicInbox(join(dirs.make(), "none.jsonl"), 0)).toEqual({
      messages: [],
      malformed: [],
      nextOffset: 0,
    })
  })

  test("#given two complete lines and a partly written third #when it is read #then the two arrive in order and the offset stops before the partial line", () => {
    const dir = dirs.make()
    const path = join(dir, "chat.jsonl")
    const complete = inboxLine(1, "chat", { text: "one" }) + inboxLine(2, "chat", "two")
    appendFileSync(path, complete + '{"seq":3,"topic":"ch')
    const read = readApplicationTopicInbox(path, 0)
    expect(read.messages.map((m) => [m.seq, m.body])).toEqual([
      [1, { text: "one" }],
      [2, "two"],
    ])
    expect(read.messages[0]).toEqual({
      seq: 1,
      topic: "chat",
      atMs: 1_700_000_000_001,
      principal: { kind: "remote-device", id: "dev-peer" },
      body: { text: "one" },
    })
    expect(read.nextOffset).toBe(Buffer.byteLength(complete))
    appendFileSync(path, 'at","atMs":1,"principal":null,"body":3}\n')
    expect(readApplicationTopicInbox(path, read.nextOffset).messages.map((m) => m.seq)).toEqual([3])
  })

  test("#given a complete line that is not a message #when it is read #then it is reported malformed and the lines around it still arrive", () => {
    const dir = dirs.make()
    mkdirSync(dir, { recursive: true })
    const path = join(dir, "chat.jsonl")
    appendFileSync(path, inboxLine(1, "chat", 1) + "not json\n" + '{"seq":"2"}\n' + inboxLine(2, "chat", 2))
    const read = readApplicationTopicInbox(path, 0)
    expect(read.messages.map((m) => m.seq)).toEqual([1, 2])
    expect(read.malformed).toHaveLength(2)
  })
})
