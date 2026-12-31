import { expect, spyOn, test } from "bun:test"
import { appendFileSync, writeFileSync } from "node:fs"
import { join } from "node:path"

import * as fs from "@oh-my-opencode/memory-core/fs"
import { consumePendingReflectionCompletions, renderReflectionCompletionEntry } from "./completion"
import { recoverRetainedNotices } from "./retained-notice"
import { retainedFixture as fixture } from "./retained-recovery.test-support"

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

test("#given old receipts #when a new folder appears #then probe no old folders during startup and report only the new one", async () => {
  const f = await fixture()
  for (let i = 0; i < 64; i++) {
    f.save("old-" + i)
  }
  await recoverRetainedNotices(f.session("migration"), [])
  await Promise.all(f.scans)
  expect(f.entries).toHaveLength(64)
  f.entries.length = 0
  f.save("new")
  const probes = spyOn(fs, "existsSync")
  const reads = spyOn(fs, "readdir")
  const stats = spyOn(fs, "lstat")
  try {
    await recoverRetainedNotices(f.session("fresh"), [])
    const calls = [...probes.mock.calls, ...reads.mock.calls, ...stats.mock.calls]
    expect(calls.filter(([path]) => String(path).includes(join(f.kept, "old-")))).toHaveLength(0)
  } finally {
    probes.mockRestore()
    reads.mockRestore()
    stats.mockRestore()
  }
  await Promise.all(f.scans)
  expect(f.entries).toEqual([expect.objectContaining({ runId: "new" })])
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
