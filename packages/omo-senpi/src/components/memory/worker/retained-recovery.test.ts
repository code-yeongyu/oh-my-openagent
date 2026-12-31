import { expect, onTestFinished, spyOn, test } from "bun:test"
import { appendFileSync, mkdirSync, realpathSync, writeFileSync } from "node:fs"
import { mkdtemp, rm } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"

import * as fs from "@oh-my-opencode/memory-core/fs"
import { consumePendingReflectionCompletions, renderReflectionCompletionEntry } from "./completion"
import { recapFixture } from "./reflection-recap.test-support"
import { recoverRetainedNotices } from "./retained-notice"
import { createRetainedSession } from "./retained-session"

async function fixture() {
  const root = realpathSync.native(await mkdtemp(join(tmpdir(), "kept-session-")))
  onTestFinished(() => rm(root, { recursive: true, force: true }))
  const { context, completionsDir, record } = await recapFixture(root, { finishedAt: new Date().toISOString() })
  const repo = context.identityPaths.repo
  const kept = join(repo, ".git", "omo-kept")
  const current = join(repo, "work.md")
  mkdirSync(kept, { recursive: true })
  writeFileSync(current, "New text")
  function save(id: string, text = "Editor save", subdir = "") {
    const folder = join(kept, id, "attempt", subdir)
    mkdirSync(folder, { recursive: true })
    const path = join(folder, "work.md")
    writeFileSync(path, text)
    return path
  }
  const entries: unknown[] = []
  const scans: Promise<unknown>[] = []
  function session(id: string, write?: (entry: unknown, file: string) => void) {
    const file = join(root, id + ".jsonl")
    let leaf: unknown
    const sessionManager = { getLeafEntry: async () => leaf, getSessionFile: () => write && file }
    return {
      identityContext: context,
      sessionId: id,
      trackNoticeScan: (scan: Promise<unknown>) => scans.push(scan),
      retainedSession: createRetainedSession({ sessionManager }, () => true),
      api: {
        registerEntryRenderer() {},
        appendEntry(customType: string, data?: unknown) {
          entries.push(data)
          leaf = { type: "custom", customType, data, id: "entry-" + entries.length }
          write?.(leaf, file)
        },
      },
    }
  }
  return { kept, entries, scans, session, save, context, completionsDir, record }
}

test.each([
  [false, ""],
  [true, ""],
  [false, "removed-dir"],
] as const)(
  "#given an unreadable copy (record present %s, folder %s) #when draining twice #then name its path and cause once and deliver every other notice",
  async (pending, subdir) => {
    const f = await fixture()
    const bad = f.save("a-bad", "Editor save", subdir)
    f.save("b-good")
    if (pending)
      writeFileSync(
        join(f.completionsDir, "a-bad.json"),
        JSON.stringify({ ...f.record, runId: "a-bad", retainedFolder: join(f.kept, "a-bad") }),
      )
    const read = fs.readFile
    const fault = spyOn(fs, "readFile").mockImplementation(((path: string, ...args: []) => {
      if (path === bad) throw Object.assign(new Error("Access denied"), { code: "EACCES", path })
      return read(path, ...args)
    }) as typeof read)
    try {
      for (const id of ["first", "again"])
        await consumePendingReflectionCompletions(f.completionsDir, f.context.identity, f.session(id))
    } finally {
      fault.mockRestore()
    }
    const theme = { fg: (_: string, text: string) => text, bg: (_: string, text: string) => text }
    const lines = f.entries.map((data) =>
      renderReflectionCompletionEntry({ data } as never, { expanded: false }, theme as never)
        ?.render(400)
        .join(""),
    )
    expect(lines.filter((line) => line?.includes(bad) && line.includes("EACCES"))).toHaveLength(1)
    expect(lines.filter((line) => line?.includes(join(f.kept, "b-good")))).toHaveLength(1)
    expect(f.entries.filter((entry) => !(entry as { retainedFolder?: string }).retainedFolder)).toHaveLength(1)
  },
)

const large = JSON.stringify({ type: "message", text: "x".repeat(300_000) }) + "\n"

test.each(["buffered output", "large notice", "crash after append"] as const)(
  "#given %s #when large tool results surround a persisted entry #then confirm its own id across restarts",
  async (scenario) => {
    const f = await fixture()
    f.save("save")
    const live = f.session("first", (entry, file) => {
      const encoded = JSON.stringify(scenario === "large notice" ? { extra: large, ...Object(entry) } : entry)
      appendFileSync(file, (scenario === "buffered output" ? large : "") + encoded + "\n" + large)
      if (scenario === "crash after append") throw new Error("Interrupted")
    })
    try {
      await recoverRetainedNotices(live, [])
    } catch (error) {
      expect(scenario).toBe("crash after append")
      expect(String(error)).toContain("Interrupted")
    } finally {
      await live.retainedSession.close()
    }
    for (const id of ["second", "third"]) await recoverRetainedNotices(f.session(id), [])
    expect(f.entries).toHaveLength(1)
  },
)

test("#given old receipts #when a new folder appears #then revisit only unacknowledged runs", async () => {
  const f = await fixture()
  for (let i = 0; i < 64; i++) {
    f.save("old-" + i)
    writeFileSync(join(f.kept, "old-" + i, "notified.json"), JSON.stringify({ status: "consumed" }))
  }
  await recoverRetainedNotices(f.session("migration"), [])
  await Promise.all(f.scans)
  f.save("new")
  const probes = spyOn(fs, "existsSync")
  const reads = spyOn(fs, "readdir")
  const stats = spyOn(fs, "lstat")
  try {
    await recoverRetainedNotices(f.session("fresh"), [])
    await Promise.all(f.scans)
    expect(f.entries).toEqual([expect.objectContaining({ runId: "new" })])
    const calls = [...probes.mock.calls, ...reads.mock.calls, ...stats.mock.calls]
    expect(calls.filter(([path]) => String(path).includes(join(f.kept, "old-")))).toHaveLength(0)
  } finally {
    probes.mockRestore()
    reads.mockRestore()
    stats.mockRestore()
  }
})

test("#given many unreported identical copies #when one changes later #then check them off the startup path and report the change", async () => {
  const f = await fixture()
  for (let i = 0; i < 64; i++) f.save("old-" + i, "New text")
  await recoverRetainedNotices(f.session("first"), [])
  await Promise.all(f.scans)
  expect(f.entries).toHaveLength(0)
  f.save("old-63", "Written through an old descriptor")
  const reads = spyOn(fs, "readdir")
  try {
    await recoverRetainedNotices(f.session("again"), [])
    const beforeReturn = reads.mock.calls.length
    await Promise.all(f.scans)
    expect(f.entries).toEqual([expect.objectContaining({ runId: "old-63" })])
    expect(beforeReturn).toBeLessThan(5)
  } finally {
    reads.mockRestore()
  }
})

test("#given a different notice id in an otherwise matching entry #when checking the file #then keep delivery pending", async () => {
  const f = await fixture()
  f.save("save")
  const live = f.session("first", (entry, file) => {
    const value = JSON.parse(JSON.stringify(entry))
    value.data.retainedNoticeId = "unrelated"
    appendFileSync(file, JSON.stringify(value) + "\n")
  })
  await recoverRetainedNotices(live, [])
  await live.retainedSession.close()
  await recoverRetainedNotices(f.session("second"), [])
  expect(f.entries).toHaveLength(2)
})

test("#given a run directory that cannot be listed #when starting again #then report its path once and continue", async () => {
  const f = await fixture()
  f.save("blocked")
  f.save("other")
  const path = join(f.kept, "blocked")
  const list = fs.readdir
  const spy = spyOn(fs, "readdir").mockImplementation(((dir: string, ...args: []) => {
    if (dir === path) throw Object.assign(new Error("Access denied"), { code: "EACCES", path })
    return list(dir, ...args)
  }) as typeof list)
  try {
    for (const id of ["first", "second"]) await recoverRetainedNotices(f.session(id), [])
  } finally {
    spy.mockRestore()
  }
  expect(f.entries).toHaveLength(2)
  expect(JSON.stringify(f.entries)).toContain("EACCES")
  expect(f.entries).toContainEqual(expect.objectContaining({ retainedFolder: path }))
  expect(f.entries).toContainEqual(expect.objectContaining({ runId: "other" }))
})
