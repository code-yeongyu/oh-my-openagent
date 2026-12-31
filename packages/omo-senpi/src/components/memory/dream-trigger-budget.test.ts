import { expect, spyOn, test } from "bun:test"
import { readFile, readdir, writeFile, symlink, lstat } from "node:fs/promises"
import { dirname, join } from "node:path"
import * as fs from "@oh-my-opencode/memory-core/fs"
import { createNodeGitExec, GitMemoryRepo } from "@oh-my-opencode/memory-core"
import { budgetFixture, note } from "./dream-trigger-budget.test-support"

test("#given a failed miss write #when a dream settles #then it logs and releases the reservation", async () => {
  // given
  const f = await budgetFixture()
  await f.check()
  const rename = fs.rename
  const warn = spyOn(console, "warn").mockImplementation(() => undefined)
  const fail = spyOn(fs, "rename").mockImplementation(async (from, to) => {
    if (String(to) === f.history) throw new Error("miss write failed")
    await rename(from, to)
  })
  try {
    // when
    const result = await f.finish()
    // then
    expect(result).toMatchObject({ outcome: "no_changes", reason: "budget_not_met" })
    expect(await f.store.readState()).toEqual({})
    expect(warn).toHaveBeenCalled()
    expect(fs.existsSync(f.history)).toBe(false)
  } finally {
    fail.mockRestore()
    warn.mockRestore()
  }
})

test.each(["{", "null", "{}"])(
  "#given corrupt history %s #when reserving #then it is logged and moved aside",
  async (raw) => {
    // given
    const f = await budgetFixture()
    await writeFile(f.history, raw)
    const warn = spyOn(console, "warn").mockImplementation(() => undefined)
    try {
      // when
      expect((await f.pressure()).status).toBe("active")
      // then
      expect(warn).toHaveBeenCalled()
      const dir = dirname(f.history)
      const aside = (await readdir(dir)).find((name) => name.startsWith("budget-misses.json."))
      const moved = join(dir, aside ?? "missing")
      expect(await readFile(moved, "utf8")).toBe(raw)
      expect(fs.existsSync(f.history)).toBe(false)
    } finally {
      warn.mockRestore()
    }
  },
)

test("#given nine missed trees and one broken entry #when reserving #then the newest eight valid trees remain", async () => {
  // given
  const f = await budgetFixture()
  for (let i = 0; i < 9; i++) {
    if (i > 0) await f.commit("system/100.md", note(100 + i))
    await f.check()
    await f.finish()
    f.advance(2)
  }
  const valid = await f.misses()
  expect(valid).toHaveLength(8)
  expect(new Set(valid.map(({ systemTree }) => systemTree)).size).toBe(8)
  // when
  await writeFile(f.history, JSON.stringify([valid[0], { ...valid[1], files: [{}] }, ...valid.slice(1)]))
  // then
  expect(await f.pressure()).toEqual({ status: "unchanged_system" })
  expect(await f.misses()).toEqual(valid)
  await f.commit("system/100.md", note(100))
  expect((await f.pressure()).status).toBe("active")
}, 20000)

test("#given a reachable tip without a receipt #when recovery sees newer HEAD #then that tree stays eligible", async () => {
  // given
  const f = await budgetFixture()
  await f.check()
  // when
  const result = await f.finish(async (dir) => {
    const child = new GitMemoryRepo({ dir, agentId: "test" })
    await writeFile(join(dir, "system/100.md"), note(110))
    await child.commitWrite(["system/100.md"], "update note", { agentId: "test", authorName: "Test" })
    const tip = await child.head()
    if (!tip) throw new Error("Missing tip")
    const merge = await createNodeGitExec().run(["merge", "--ff-only", tip], { cwd: f.paths.repo, timeoutMs: 5000 })
    if (merge.code) throw new Error(merge.stderr)
    await f.commit("system/100.md", note(120))
  })
  // then
  expect(result?.outcome).toBe("merged")
  f.advance(2)
  expect(await f.check()).toMatchObject({ fired: true })
  expect(fs.existsSync(f.history)).toBe(false)
})

test("#given a concurrent system writer #when the dream merges cleanly #then the combined tree stays eligible", async () => {
  // given
  const f = await budgetFixture()
  await f.check()
  // when
  const result = await f.finish(async (dir) => {
    await writeFile(join(dir, "system/100.md"), note(119))
    await f.commit("system/200.md", note(219))
  })
  // then
  expect(result?.outcome).toBe("merged")
  expect(result?.reason).toBeUndefined()
  expect(await f.repo.show("HEAD", "system/100.md")).toBe(note(119))
  expect(await f.repo.show("HEAD", "system/200.md")).toBe(note(219))
  expect(fs.existsSync(f.history)).toBe(false)
  expect((await f.pressure()).status).toBe("active")
})

test.each(["directory", "link", "oversized"])(
  "#given %s history #when reserving and recording #then the path is never opened or replaced",
  async (kind) => {
    // given
    const f = await budgetFixture()
    if (kind === "directory") await fs.mkdir(f.history)
    if (kind === "link") await symlink(join(dirname(f.history), "state.json"), f.history, "file")
    if (kind === "oversized") await writeFile(f.history, " ".repeat(1024 * 1024))
    const before = await lstat(f.history)
    const opened = spyOn(fs, "open")
    const read = spyOn(fs, "readFile")
    const warn = spyOn(console, "warn").mockImplementation(() => undefined)
    try {
      // when
      expect((await f.pressure()).status).toBe("active")
      expect((await f.finish())?.outcome).toBe("no_changes")
      // then
      expect(opened.mock.calls.some(([path]) => path === f.history)).toBe(false)
      expect(read.mock.calls.some(([path]) => path === f.history)).toBe(false)
      expect(warn).toHaveBeenCalled()
      expect((await lstat(f.history)).ino).toBe(before.ino)
    } finally {
      warn.mockRestore()
      opened.mockRestore()
      read.mockRestore()
    }
  },
)

for (const deferred of [false, true]) {
  test.each(["pressure-first", "pressure-last"])(
    "#given a shared pending slot #when %s and deferred=" + deferred + " #then snapshots and the other trigger survive",
    async (order) => {
      for (const trigger of ["manual", "step-count"] as const) {
        // given
        const f = await budgetFixture()
        await f.check()
        if (deferred) {
          await f.finish()
          await f.commit("system/100.md", note(125))
          await f.manual()
        }
        await f.journal.reconcile([{ kind: "assistant", messageId: "entry", textBlocks: ["note"] }])
        const snapshot = await f.journal.captureReflectionSnapshot()
        if (!snapshot) throw new Error("Missing snapshot")
        const request = { trigger, conversationIds: ["pending"], snapshots: [{ conversationId: "pending", snapshot }] }
        if (order === "pressure-first") await f.pressure()
        await f.store.tryReserve(request)
        if (order === "pressure-last") await f.pressure()
        // when
        if (deferred) {
          await f.commit("system/100.md", note(100))
          const { active } = await f.store.readState()
          if (!active) throw new Error("Missing active run")
          await f.store.complete(active.runId, "failed", { deferPending: true })
          await f.store.promotePending()
        } else await f.finish()
        // then
        const state = await f.store.readState()
        expect(state.pending).toBeUndefined()
        expect(state.active?.request).toMatchObject(request)
        expect(state.active?.request.origin).toBeUndefined()
      }
    },
  )
}
