import { expect, spyOn, test } from "bun:test"
import { readFile, readdir, writeFile } from "node:fs/promises"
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

test.each(["{", "null", "{}", "unreadable"])(
  "#given corrupt history %s #when reserving #then it is logged and moved aside",
  async (raw) => {
    // given
    const f = await budgetFixture()
    if (raw === "unreadable") await fs.mkdir(f.history)
    else await writeFile(f.history, raw)
    const warn = spyOn(console, "warn").mockImplementation(() => undefined)
    try {
      // when
      expect((await f.pressure()).status).toBe("active")
      // then
      expect(warn).toHaveBeenCalled()
      const dir = dirname(f.history)
      const aside = (await readdir(dir)).find((name) => name.startsWith("budget-misses.json."))
      const moved = join(dir, aside ?? "missing")
      if (raw === "unreadable") expect((await fs.stat(moved)).isDirectory()).toBe(true)
      else expect(await readFile(moved, "utf8")).toBe(raw)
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
