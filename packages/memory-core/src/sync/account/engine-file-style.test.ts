import { afterAll, afterEach, expect, test } from "bun:test"
import { readFile, writeFile } from "node:fs/promises"
import { join } from "node:path"

import { removeWorldStateDirs } from "../recovery/testing/world.test-support.ts"
import { twoMembers } from "./testing/two-members.test-support.ts"

// #15913: a synced file keeps its line endings and byte-order mark on every device (sync-design §2,
// "Recorded style"), through two production engines over the account session.

const cleanup: (() => Promise<unknown>)[] = []
afterEach(async () => {
  for (const fn of cleanup.splice(0).reverse()) await fn()
})
afterAll(removeWorldStateDirs)

type Members = Awaited<ReturnType<typeof twoMembers>>
type Member = Members[0]

const read = (member: Member, name: string) => readFile(join(member.repo, name), "utf8")
const batches = (server: Members[2]) => {
  let count = 0
  for (let seq = 0; seq < 256; seq++) if (server.objectOf(seq) !== undefined) count++
  return count
}

test("a CRLF, a BOM and a CRLF+BOM file land byte-exact on the other device, both ways, after an edit", async () => {
  const [a, b] = await twoMembers("acct-style-roundtrip", cleanup)
  const files = {
    "crlf.md": "---\r\ndescription: probe\r\n---\r\ncrlf body\r\n",
    "bom.md": "\ufeff---\ndescription: probe\n---\nbom\n",
    "both.md": "\ufeff---\r\ndescription: probe\r\n---\r\nwindows body\r\nsecond line\r\n",
  }
  for (const [name, text] of Object.entries(files)) await writeFile(join(a.repo, name), text)
  await a.sync.engine.runCycle()
  await b.sync.engine.runCycle()
  for (const [name, text] of Object.entries(files)) expect(await read(b, name)).toBe(text)

  const edited = "\ufeff---\r\ndescription: edited on b\r\n---\r\nwindows body\r\nsecond line\r\nthird line\r\n"
  await writeFile(join(b.repo, "both.md"), edited)
  await b.sync.engine.runCycle()
  await a.sync.engine.runCycle()
  expect(await read(a, "both.md")).toBe(edited)
  for (const [name, text] of Object.entries(files)) if (name !== "both.md") expect(await read(a, name)).toBe(text)
})

test("an LF re-save of a CRLF+BOM file creates no version; an LF content edit carries LF to the other device", async () => {
  const [a, b, server] = await twoMembers("acct-style-no-pingpong", cleanup)
  const windows = "\ufeff---\r\ndescription: probe\r\n---\r\nline one\r\nline two\r\n"
  await writeFile(join(a.repo, "note.md"), windows)
  await a.sync.engine.runCycle()
  await b.sync.engine.runCycle()
  expect(await read(b, "note.md")).toBe(windows)

  const sent = batches(server)
  await writeFile(join(b.repo, "note.md"), "---\ndescription: probe\n---\nline one\nline two\n")
  await b.sync.engine.runCycle()
  await a.sync.engine.runCycle()
  expect(batches(server)).toBe(sent)
  expect(await read(a, "note.md")).toBe(windows)

  const mac = "---\ndescription: probe\n---\nline one\nline two\nfrom the mac\n"
  await writeFile(join(b.repo, "note.md"), mac)
  await b.sync.engine.runCycle()
  await a.sync.engine.runCycle()
  expect(await read(a, "note.md")).toBe(mac)
})

test("a mixed-ending file reaches the other device in one style, its dominant one", async () => {
  const [a, b] = await twoMembers("acct-style-mixed", cleanup)
  const mixed = "---\r\ndescription: mixed\n---\r\nfirst\r\nsecond\nthird\r\n"
  await writeFile(join(a.repo, "mixed.md"), mixed)
  await a.sync.engine.runCycle()
  await b.sync.engine.runCycle()
  expect(await read(b, "mixed.md")).toBe(mixed.replaceAll("\r\n", "\n").replaceAll("\n", "\r\n"))
  expect(await read(a, "mixed.md")).toBe(mixed)
})

test("a device joining with its own BOM copy of a file keeps the BOM, and both devices end with the same bytes", async () => {
  const [a, b] = await twoMembers("acct-style-join", cleanup)
  await writeFile(join(a.repo, "note.md"), "---\ndescription: probe\n---\nfrom a\n")
  await a.sync.engine.runCycle()
  await writeFile(join(b.repo, "note.md"), "\ufeff---\ndescription: probe\n---\nfrom b\n")
  await b.sync.engine.runCycle()
  await a.sync.engine.runCycle()
  await b.sync.engine.runCycle()
  const onB = await read(b, "note.md")
  expect(onB.startsWith("\ufeff---\n")).toBe(true)
  expect(onB.split("\ufeff").length).toBe(2)
  expect(await read(a, "note.md")).toBe(onB)
})
