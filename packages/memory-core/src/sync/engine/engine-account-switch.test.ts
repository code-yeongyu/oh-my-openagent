import { afterEach, expect, test } from "bun:test"
import { execFile } from "node:child_process"
import { promisify } from "node:util"

import { GitMemoryRepo } from "../../git"
import { runMemoryTool } from "../../tools/memory"

import { type Device, makeDevice } from "./engine-harness.test-support"
import { FakeSyncServer } from "./fake-server.test-support"

// #14481: one device signs out of account A and signs in to account B over the same memory repository and
// device state dir. The space id comes from the binding and the device peer from the machine, so neither
// changes; the journal (applied cursor, outbox, item docs) built on A's chain must not be resumed on B's.

const devices: Device[] = []
afterEach(async () => {
  for (const d of devices.splice(0)) await d.dispose()
})

const note = (body: string) => `---\ndescription: account switch note\n---\n${body}`

async function settle(...ds: Device[]): Promise<void> {
  for (let round = 0; round < 3; round += 1) for (const d of ds) await d.engine.runCycle()
}

const SETTLE_LIMIT_MS = 4_000

async function settleWithin(what: string, ...ds: Device[]): Promise<void> {
  let timer: ReturnType<typeof setTimeout> | undefined
  const limit = new Promise<never>((_, reject) => {
    timer = setTimeout(
      () => reject(new Error(`waited ${SETTLE_LIMIT_MS} ms for ${what}; it never settled`)),
      SETTLE_LIMIT_MS,
    )
  })
  try {
    await Promise.race([settle(...ds), limit])
  } finally {
    clearTimeout(timer)
  }
}

test("#given a device that synced on account A #when it signs in to account B on the same repository #then its first push on B succeeds and B carries only what it writes after the switch", async () => {
  const serverA = new FakeSyncServer()
  const serverB = new FakeSyncServer()
  const d = await makeDevice(serverA, "d", undefined, { realStore: true, account: "acc_a" })
  const peerOnA = await makeDevice(serverA, "a2", undefined, { realStore: true, account: "acc_a" })
  const e = await makeDevice(serverB, "e", undefined, { realStore: true, account: "acc_b" })
  devices.push(d, peerOnA, e)
  await d.write("one.md", note("one on a\n"))
  await settle(d, peerOnA)
  expect(serverA.head).toBeGreaterThan(serverB.head)
  const headOfA = serverA.head

  await d.restart(undefined, undefined, { server: serverB, account: "acc_b" })
  await d.engine.runCycle()
  await d.write("after-switch.md", note("written on b\n"))
  await settleWithin("the first cycles on account B", d, e)

  expect(await e.read("after-switch.md")).toBe(note("written on b\n"))
  expect(await e.read("one.md")).toBeNull()
  expect(serverA.head).toBe(headOfA)
  expect(await peerOnA.read("after-switch.md")).toBeNull()
})

// #14481 review r1 H1: a note of the same name on both accounts. B's chain delivers its copy onto the device; a switch
// back to A must find A's copy, never seal B's text into A's chain. A file the sync refuses to own stays put throughout:
// its name carries a format character (U+200B) the key grammar refuses and NFC keeps, which every OS stores as one
// entry (a reserved character such as `:` names an NTFS stream, #15234).
const NOT_SYNCED = "scratch\u200bkeep.txt"
test("#given a note of the same name on both accounts #when the device switches A to B and back #then each account keeps its own copy and a non-sync file is untouched", async () => {
  const serverA = new FakeSyncServer()
  const serverB = new FakeSyncServer()
  const d = await makeDevice(serverA, "d", undefined, { realStore: true, account: "acc_a" })
  const peerOnA = await makeDevice(serverA, "a2", undefined, { realStore: true, account: "acc_a" })
  const e = await makeDevice(serverB, "e", undefined, { realStore: true, account: "acc_b" })
  devices.push(d, peerOnA, e)
  await d.write("shared.md", note("text only account a ever wrote\n"))
  await d.write(NOT_SYNCED, "not a memory\n")
  await e.write("shared.md", note("text only account b ever wrote\n"))
  await settle(d, peerOnA)
  await settle(e)

  await d.restart(undefined, undefined, { server: serverB, account: "acc_b" })
  await settleWithin("the switch to account B", d, e)
  expect(await d.read("shared.md")).toBe(note("text only account b ever wrote\n"))
  expect(await d.read(NOT_SYNCED)).toBe("not a memory\n")
  expect(d.store.keys()).not.toContain(NOT_SYNCED)

  await d.restart(undefined, undefined, { server: serverA, account: "acc_a" })
  await settleWithin("the switch back to account A", d, peerOnA)
  expect(await d.read("shared.md")).toBe(note("text only account a ever wrote\n"))
  expect(await peerOnA.read("shared.md")).toBe(note("text only account a ever wrote\n"))
  expect(await e.read("shared.md")).toBe(note("text only account b ever wrote\n"))
  expect(await d.read(NOT_SYNCED)).toBe("not a memory\n")
  // A peer runs the same grammar before it writes a key, so only the capturing device's own store can show a leak.
  expect(d.store.keys()).not.toContain(NOT_SYNCED)
})

const git = async (root: string, ...args: string[]): Promise<string> =>
  (await promisify(execFile)("git", args, { cwd: root })).stdout.trim()

/** A write through the memory tool: the writer lock, the clean-tree check and the commit a person's agent runs. */
const toolWrite = (root: string, path: string) =>
  runMemoryTool({
    repo: new GitMemoryRepo({ dir: root, agentId: "agent-switch" }),
    lock: (_domain, operation) => operation(),
    params: {
      command: "create",
      reason: `write ${path}`,
      file_path: path,
      description: "written by the memory tool",
      file_text: "tool text",
      author: { agentId: "agent-switch", authorName: "Switch Agent" },
    },
  })

// #15422: the switch parks A's files out of the working tree; unless that lands as a commit the repository stays dirty,
// every memory tool write is refused, and HEAD (what the prompt is compiled from) still carries A's notes.
test("#given a device that synced on account A #when it switches to B and back #then each switch is committed, memory tool writes succeed and HEAD holds only the active account's notes", async () => {
  const serverA = new FakeSyncServer()
  const serverB = new FakeSyncServer()
  const d = await makeDevice(serverA, "d", undefined, { realStore: true, account: "acc_a" })
  devices.push(d)
  await toolWrite(d.repo.root, "a-note.md")
  await settle(d)
  expect(await git(d.repo.root, "ls-tree", "--name-only", "HEAD")).toContain("a-note.md")
  const aNote = await git(d.repo.root, "show", "HEAD:a-note.md")

  await d.restart(undefined, undefined, { server: serverB, account: "acc_b" })
  await settleWithin("the switch to account B", d)
  expect(await git(d.repo.root, "status", "--porcelain")).toBe("")
  expect(await git(d.repo.root, "ls-tree", "--name-only", "HEAD")).not.toContain("a-note.md")
  await toolWrite(d.repo.root, "b-note.md")
  expect(await git(d.repo.root, "status", "--porcelain")).toBe("")

  await d.restart(undefined, undefined, { server: serverA, account: "acc_a" })
  await settleWithin("the switch back to account A", d)
  expect(await git(d.repo.root, "status", "--porcelain")).toBe("")
  const head = (await git(d.repo.root, "ls-tree", "--name-only", "HEAD")).split("\n")
  expect(head).toContain("a-note.md")
  expect(head).not.toContain("b-note.md")
  expect(await git(d.repo.root, "show", "HEAD:a-note.md")).toBe(aNote)
  await toolWrite(d.repo.root, "a-later.md")
  expect(await git(d.repo.root, "status", "--porcelain")).toBe("")
})
