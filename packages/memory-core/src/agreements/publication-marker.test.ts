import { expect, test } from "bun:test"
import { existsSync } from "node:fs"
import { appendFile, readFile, rename, unlink, writeFile } from "node:fs/promises"
import { join } from "node:path"
import { GitMemoryRepo } from "../git"
import { command, commitDraft, devices, id, interrupt, killWriter } from "./devices.test-support"
import { readLedger } from "./ledger"
import { settleLedger } from "./publication"
import { markerPath } from "./publication-marker"
import { AGREEMENTS_LOG_PATH as log, AGREEMENTS_PATH as list, ledgerPaths } from "./types"

const add = { op: "add", scope: "global", text: "Check the date" } as const
const ack = { op: "ack", id } as const

async function saveAndStop(repo: GitMemoryRepo) {
  await command(repo, add)
  const stopped = interrupt(repo, "HEAD")
  await command(repo, ack)
  stopped()
  expect(existsSync(markerPath(repo.dir))).toBe(true)
}

test.each(["missing", "truncated", "checksum", "another commit", "another repo"])(
  "#given an unfinished checkout #when the marker is %s #then it cannot take ownership of the index",
  async (problem) => {
    const { a, b } = await devices()
    await saveAndStop(a)
    const file = markerPath(a.dir)
    if (problem === "missing") await unlink(file)
    if (problem === "truncated") await writeFile(file, "{")
    if (problem === "checksum") {
      const saved = JSON.parse(await readFile(file, "utf8"))
      saved.data.current.head = "0".repeat(40)
      await writeFile(file, JSON.stringify(saved))
    }
    if (problem === "another commit") await commitDraft(a)
    if (problem === "another repo") {
      await saveAndStop(b)
      await writeFile(file, await readFile(markerPath(b.dir)))
    }
    const head = await a.head()
    const before = await a.pathState.captureAll(ledgerPaths)
    await expect(settleLedger(a.dir)).rejects.toThrow(log)
    expect(await a.head()).toBe(head)
    expect(await a.pathState.captureAll(ledgerPaths)).toEqual(before)
    expect(existsSync(file)).toBe(false)
  },
)

test("#given an unpublished marker #when HEAD never advanced #then it is cleared without checkout", async () => {
  const { a } = await devices()
  const before = await a.pathState.captureAll(ledgerPaths)
  await killWriter(a, "before HEAD", { command: add })
  expect(existsSync(markerPath(a.dir))).toBe(true)
  await settleLedger(a.dir)
  expect(existsSync(markerPath(a.dir))).toBe(false)
  expect(await a.pathState.captureAll(ledgerPaths)).toEqual(before)
  expect((await readLedger(a)).rows.map((row) => row.text)).not.toContain(add.text)
})

test("#given two linked worktrees #when one has an unfinished save #then only its own checkout resumes", async () => {
  const { a } = await devices()
  const dir = join(a.dir, "..", "other")
  await a.git.run(["worktree", "add", "--detach", dir, "HEAD"])
  const other = new GitMemoryRepo({ dir, agentId: "other" })
  await saveAndStop(other)
  const path = markerPath(dir)
  expect(path).not.toBe(markerPath(a.dir))
  const saved = await readFile(path)
  await command(a, add)
  expect(await readFile(path)).toEqual(saved)
  await settleLedger(dir)
  expect(existsSync(path)).toBe(false)
  expect((await readLedger(other)).rules.get(id)?.n).toBe(0)
  expect((await readLedger(a)).rules.get(id)?.n).toBe(2)
  expect(await other.status()).toBe("")
})

test.each([list, log])("#given a valid marker #when the person replaces %s #then the edit is held", async (path) => {
  const { a } = await devices()
  await saveAndStop(a)
  const file = join(a.dir, path)
  await writeFile(file, "Work in progress\n")
  const before = await a.pathState.captureAll(ledgerPaths)
  await expect(settleLedger(a.dir)).rejects.toThrow(path)
  expect(await a.pathState.captureAll(ledgerPaths)).toEqual(before)
  expect(existsSync(markerPath(a.dir))).toBe(true)
})

test.each([list, log])(
  "#given a completed save #when the person stages valid text in %s #then sync cannot take it",
  async (path) => {
    const { a, sync } = await devices()
    await command(a, add)
    await appendFile(
      join(a.dir, path),
      path === list ? "- [global] Other\n" : '{"op":"ack","id":"1111111111","t":4,"keys":[],"shown":2}\n',
    )
    await a.git.run(["add", "--", path])
    const staged = await a.pathState.capture(path)
    await expect(sync()).rejects.toThrow(path)
    expect(await a.pathState.capture(path)).toEqual(staged)
  },
)

test.each([list, log])(
  "#given a cut after the final file #when I restage the old %s #then sync preserves the choice",
  async (path) => {
    const { a, sync } = await devices()
    await command(a, add)
    await killWriter(a, "work " + log, { command: ack })
    expect(await a.status()).toBe("")
    await a.git.run(["restore", "--source=HEAD^", "--staged", "--", path])
    const before = await a.pathState.captureAll(ledgerPaths)
    await expect(sync()).rejects.toThrow(path)
    expect(await a.pathState.captureAll(ledgerPaths)).toEqual(before)
  },
)

test("#given the log index was written #when I restore both copies of the previous list #then sync cannot claim its index", async () => {
  const { a, sync } = await devices()
  await command(a, add)
  await killWriter(a, "index " + log, { command: ack })
  await a.git.run(["restore", "--source=HEAD^", "--staged", "--worktree", "--", list])
  const before = await a.pathState.captureAll(ledgerPaths)
  await expect(sync()).rejects.toThrow(list)
  expect(await a.pathState.captureAll(ledgerPaths)).toEqual(before)
})

test.each(["HEAD", "index", list, "editor replacement"])(
  "#given a retirement stopped at %s #when I append a comment #then the list and log still agree",
  async (step) => {
    const { a, sync } = await devices()
    await command(a, add)
    const rows = (await readLedger(a)).rows
    const last = rows.at(-1)
    if (!last || rows.length !== 2) throw Error("Expected two rules")
    const id = last.id
    const original = await a.show("HEAD", list)
    const stopped = interrupt(a, step === "editor replacement" ? "index" : step)
    await command(a, { op: "retire", id })
    stopped()
    const saved = await a.show("HEAD", list)
    expect(saved).not.toContain(id)
    expect(original.startsWith(saved)).toBe(true)
    const comment = "Keep a copy of the report\n"
    const file = join(a.dir, list)
    if (step === "editor replacement") {
      await writeFile(file + ".new", original + comment, { mode: 0o644 })
      await rename(file + ".new", file)
    } else await appendFile(file, comment)
    await sync()
    expect(await a.show("HEAD", list)).toBe(saved + comment)
    expect((await readLedger(a)).retired).toMatchObject([{ id }])
    expect(await a.status()).toBe("")
  },
)
