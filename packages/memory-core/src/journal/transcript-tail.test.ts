import { afterEach, describe, expect, spyOn, test } from "bun:test"
import { Buffer } from "node:buffer"
import { appendFile, mkdtemp, readFile, readdir, stat, truncate } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"

import { removeTree } from "../../../../test-support/remove-tree"
import * as resilient from "../fs/resilient"
import * as fsync from "./fsync"
import { TranscriptJournal, withLocalJournalLock } from "./store"

const roots: string[] = []
afterEach(async () => {
  for (const dir of roots.splice(0)) await removeTree(dir, { maxRetries: 10, retryDelay: 200 })
})

const messages = ["first", "second", "third"].map((text) => ({ kind: "user" as const, messageId: text, text }))

async function sample(turns = messages) {
  const journalDir = await mkdtemp(join(tmpdir(), "journal-tail-"))
  roots.push(journalDir)
  const warnings: { message: string; fields: Readonly<Record<string, unknown>> }[] = []
  const cold = () =>
    new TranscriptJournal({ journalDir, warn: (message, fields) => warnings.push({ message, fields }) })
  const journal = cold()
  await journal.reconcile(turns.slice(0, 2))
  const path = journal.transcriptPath
  const original = await readFile(path)
  return { journalDir, cold, journal, warnings, path, original }
}

describe("journal recovery at the last line", () => {
  test("#given the last nine bytes are missing #when reconciling #then the prefix survives and the fragment is kept separately", async () => {
    const { cold, warnings, path, original } = await sample()
    const cut = original.subarray(0, -9)
    const boundary = cut.lastIndexOf(10) + 1
    await truncate(path, cut.length)

    const result = await cold().reconcile(messages)

    expect(result).toEqual({ appended: 2, skipped: 1 })
    expect((await cold().readEntries()).map((row) => row.source_message_id)).toEqual(["first", "second", "third"])
    expect((await readFile(path)).subarray(0, boundary)).toEqual(cut.subarray(0, boundary))
    expect(warnings).toHaveLength(1)
    const saved = warnings[0]?.fields.savedPath
    if (typeof saved !== "string") throw new Error("Missing path to the saved fragment")
    expect(await readFile(saved)).toEqual(cut.subarray(boundary))
    expect(JSON.stringify(warnings)).not.toContain("second")
    expect(await cold().reconcile(messages)).toEqual({ appended: 0, skipped: 3 })
    expect(warnings).toHaveLength(1)
  })

  test("#given only LF is missing #when appending #then a cold locked read and a snapshot see both rows", async () => {
    const { cold, journal, warnings, path, original } = await sample()
    await truncate(path, original.length - 1)

    await journal.reconcile(messages.slice(2))

    const reader = cold()
    const rows = await reader.readEntries()
    expect(rows.map((row) => row.source_message_id)).toEqual(["first", "second", "third"])
    expect(await reader.readEntriesSnapshot()).toEqual(rows)
    expect((await readFile(path)).subarray(0, original.length)).toEqual(original)
    expect(warnings).toHaveLength(0)
  })

  test("#given a cached prefix and half a UTF8 character #when two writers catch up #then one saves the original bytes", async () => {
    const { journal, cold, path, original, warnings } = await sample()
    const fragment = Buffer.from('{"text":"한').subarray(0, -1)
    await appendFile(path, fragment)
    expect(await journal.readEntriesSnapshot()).toHaveLength(2)
    expect((await stat(path)).size).toBe(original.length + fragment.length)
    expect(warnings).toHaveLength(0)

    const results = await Promise.all([journal.reconcile(messages), cold().reconcile(messages)])

    expect(results.map((r) => r.appended).sort()).toEqual([0, 1])
    expect((await cold().readEntries()).map((row) => row.source_message_id)).toEqual(["first", "second", "third"])
    expect(warnings).toHaveLength(1)
    const saved = warnings[0]?.fields.savedPath
    if (typeof saved !== "string") throw new Error("Missing path to the saved fragment")
    expect(await readFile(saved)).toEqual(fragment)
  })

  test("#given cached rows A and B #when another writer replaces torn B with C and D #then reconciliation restores only B", async () => {
    const turns = ["A", "B", "C", "D"].map((text) => ({ kind: "user" as const, messageId: text, text }))
    const { journal, cold, path, original } = await sample(turns)
    await truncate(path, original.length - 9)
    await cold().reconcile(turns.slice(2))

    const result = await journal.reconcile(turns)

    const rows = await cold().readEntries()
    expect(rows.map((row) => row.source_message_id)).toEqual(["A", "C", "D", "B"])
    expect(await journal.readEntries()).toEqual(rows)
    expect(result).toEqual({ appended: 1, skipped: 3 })
  })

  test("#given an error syncing the repaired journal directory #when retrying #then the saved line was already announced", async () => {
    const { journal, cold, path, original, warnings } = await sample()
    await truncate(path, original.length - 9)
    const sync = fsync.syncJournalDirectory
    const spy = spyOn(fsync, "syncJournalDirectory").mockImplementation(async (dir) => {
      if ((await stat(path)).size < original.length - 9) throw new Error("Failed after repair")
      return sync(dir)
    })

    try {
      await expect(journal.reconcile(messages)).rejects.toThrow("Failed after repair")
    } finally {
      spy.mockRestore()
    }
    await cold().reconcile(messages)

    expect(warnings).toHaveLength(1)
    expect(await cold().readEntries()).toHaveLength(3)
  })

  test("#given the fragment cannot be saved #when reconciling #then no source bytes are removed", async () => {
    const { journal, path, original, warnings } = await sample()
    const cut = original.subarray(0, -9)
    await truncate(path, cut.length)
    const write = resilient.writeFile
    const spy = spyOn(resilient, "writeFile").mockImplementation(async (file, data, options) => {
      if (String(file).startsWith(path + ".cut-")) throw new Error("No space left")
      return write(file, data, options)
    })

    try {
      await expect(journal.reconcile(messages)).rejects.toThrow("No space left")
    } finally {
      spy.mockRestore()
    }

    expect(await readFile(path)).toEqual(cut)
    expect(warnings).toHaveLength(0)
    expect(await journal.reconcile(messages)).toEqual({ appended: 2, skipped: 1 })
  })

  test("#given a writer leaves a complete row without LF #when a waiting writer appends #then the rows stay separate", async () => {
    const { cold, journal, path, original } = await sample()
    let pending: Promise<unknown> | undefined
    await withLocalJournalLock(journal.lockPath, async () => {
      pending = journal.reconcile(messages.slice(2))
      await truncate(path, original.length - 1)
    })

    await pending

    expect((await cold().readEntries()).map((row) => row.source_message_id)).toEqual(["first", "second", "third"])
    expect(await readFile(path, "utf8")).not.toContain("\n\n")
  })

  test("#given corruption before the last line #when reconciling #then it remains visible as an error", async () => {
    const { cold, journalDir, path, warnings } = await sample()
    await appendFile(path, '{"bad":\n{"cut":')
    const before = await readFile(path)
    const files = await readdir(journalDir)

    await expect(cold().reconcile(messages)).rejects.toThrow()

    expect(await readFile(path)).toEqual(before)
    expect(await readdir(journalDir)).toEqual(files)
    expect(warnings).toHaveLength(0)
  })
})
