import { expect, spyOn, test } from "bun:test"
import { appendFileSync, cpSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs"
import { dirname, join } from "node:path"

import * as fs from "@oh-my-opencode/memory-core/fs"
import { recoverRetainedNotices } from "./retained-notice"
import { retainedFixture } from "./retained-recovery.test-support"

test.each([
  "reused name",
  "same-size edit",
  "another attempt",
  "restored receipt",
  "copied repository",
  "moved repository",
  "legacy receipt",
  "buffered intent",
] as const)(
  "#given a delivered folder #when its identity changes via %s #then tell the person once at the current path",
  async (change) => {
    const f = await retainedFixture()
    const first = f.save("same", "version A")
    const folder = join(f.kept, "same")
    const receipt = join(folder, "notified.json")
    const session = f.session("initial", (entry, file) => {
      appendFileSync(file, JSON.stringify(entry) + "\n")
      if (change === "buffered intent") throw new Error("Interrupt after append")
    })
    await recoverRetainedNotices(session, [])
    await session.retainedSession.close()
    expect(f.entries).toHaveLength(1)
    let next = f
    if (change === "copied repository" || change === "moved repository") {
      next = await retainedFixture()
      rmSync(next.repo, { recursive: true })
      mkdirSync(dirname(next.repo), { recursive: true })
      if (change === "moved repository") renameSync(f.repo, next.repo)
      else cpSync(f.repo, next.repo, { recursive: true })
    } else if (change === "reused name" || change === "restored receipt") {
      const old = readFileSync(receipt)
      rmSync(folder, { recursive: true })
      f.save("same", change === "reused name" ? "version B" : "version A")
      if (change === "restored receipt") writeFileSync(receipt, old)
    } else if (change === "another attempt") {
      mkdirSync(join(folder, "later"))
      writeFileSync(join(folder, "later", "idea.md"), "Later save")
    } else if (change === "legacy receipt") {
      writeFileSync(receipt, JSON.stringify({ status: "consumed" }))
    } else writeFileSync(first, "version B")
    if (change === "reused name") writeFileSync(join(next.kept, "+notified"), '"same"\n')
    else rmSync(join(next.kept, "+notified"), { force: true })
    next.entries.length = 0
    for (const id of ["second", "third"]) await recoverRetainedNotices(next.session(id), [])
    expect(next.entries).toEqual([expect.objectContaining({ retainedFolder: join(next.kept, "same") })])
  },
)

test("#given receipt reads fail even after replacement #when starting three times #then the error is shown once", async () => {
  const f = await retainedFixture()
  f.save("bad")
  const path = join(f.kept, "bad", "notified.json")
  const read = fs.readFile
  const spy = spyOn(fs, "readFile").mockImplementation(((file: string, ...args: []) => {
    if (file === path) throw Object.assign(new Error("Unreadable receipt"), { code: "EACCES", path })
    return read(file, ...args)
  }) as typeof read)
  try {
    for (const id of ["one", "two", "three"]) await recoverRetainedNotices(f.session(id), [])
  } finally {
    spy.mockRestore()
  }
  expect(f.entries).toHaveLength(1)
  expect(JSON.stringify(f.entries)).toContain("EACCES")
})

test("#given both receipt locations reject writes #when the save changes #then name the kept folder once per version and deliver other runs", async () => {
  const f = await retainedFixture()
  const copy = f.save("a")
  f.save("b")
  const open = fs.open
  const blocked = spyOn(fs, "open").mockImplementation(async (path, flags, mode) => {
    if (String(path).includes(join("a", "notifying.json.tmp-"))) {
      throw Object.assign(new Error("Read-only storage"), { path, code: "EROFS" })
    }
    return open(path, flags, mode)
  })
  try {
    for (const id of ["first", "again", "changed", "final"]) {
      if (id === "changed") writeFileSync(copy, "A later save")
      const live = f.session(id, (entry, file) => appendFileSync(file, JSON.stringify(entry) + "\n"))
      try {
        await recoverRetainedNotices(live, [])
      } finally {
        await live.retainedSession.close()
      }
      expect(f.entries).toHaveLength(id === "first" || id === "again" ? 2 : 3)
    }
  } finally {
    blocked.mockRestore()
  }
  expect(f.entries).toContainEqual(expect.objectContaining({ retainedFolder: join(f.kept, "b") }))
  const warnings = f.entries.flatMap((entry) => (entry as { retainedWarning?: string }).retainedWarning ?? [])
  expect(warnings).toHaveLength(2)
  for (const text of warnings) {
    expect(text).toContain(join(f.kept, "a"))
    expect(text).toContain("EROFS")
    expect(text).not.toContain(".tmp-")
  }
})
