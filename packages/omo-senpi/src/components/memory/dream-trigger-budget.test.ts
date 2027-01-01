import { expect, spyOn, test } from "bun:test"
import { readFile, readdir, writeFile, symlink, lstat } from "node:fs/promises"
import { dirname, join } from "node:path"
import * as fs from "@oh-my-opencode/memory-core/fs"
import {
  createNodeGitExec,
  deliverDreamBudgetMiss,
  GitMemoryRepo,
  recordDreamBudgetMiss,
} from "@oh-my-opencode/memory-core"
import { fixture, NOW_MS } from "./dream-trigger.test-support"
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

test("#given nine missed trees and malformed records #when reserving #then the newest eight valid trees remain", async () => {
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
  const paths = ["system/", "system/../people/a.md", "system//a.md", "system/./a.md", "system/a\\b.md", "system/a\0b"]
  const invalid = paths.map((path) => ({ ...valid[1], systemTree: "f".repeat(40), files: [{ path, tokens: 5 }] }))
  await writeFile(f.history, JSON.stringify([valid[0], { ...valid[1], files: [{}] }, ...valid.slice(1), ...invalid]))
  // then
  expect(await f.pressure()).toEqual({ status: "unchanged_system" })
  expect(await f.misses()).toEqual(valid)
  await f.commit("system/100.md", note(100))
  expect((await f.pressure()).status).toBe("active")
})

test("#given an unrepresentable Git name #when recording a miss #then only that file is omitted", async () => {
  // given
  const f = await budgetFixture()
  const valid = { path: "system/400.md", tokens: 100 }
  const files = [{ path: "system/bad\\name.md", tokens: 500 }, valid]
  const figures = { totalTokens: 600, targetTokens: 240, at: new Date(NOW_MS).toISOString() }
  // when
  await recordDreamBudgetMiss(f.paths, "HEAD", "HEAD", { ...figures, files })
  // then
  expect(await f.pressure()).toEqual({ status: "unchanged_system" })
  const delivered: unknown[] = []
  await deliverDreamBudgetMiss(f.paths, (miss) => {
    delivered.push(miss)
  })
  expect(delivered).toMatchObject([{ ...figures, files: [valid] }])
})

test("#given delayed finalization #when recording the miss #then its time is the child exit", async () => {
  // given
  const f = await budgetFixture()
  await f.check()
  // when
  await f.finish(async () => f.advance(48))
  // then
  expect((await f.misses())[0]?.at).toBe(new Date(NOW_MS).toISOString())
})

/** A dream's edit of `note(from)`, as large as `note(to)`: the old line stays and a line is added, so no text is lost. */
const grown = (from: number, to: number): string => `${note(from)}${"a".repeat(to - from - 1)}\n`

test("#given a reachable tip without a receipt #when recovery sees newer HEAD #then that tree stays eligible", async () => {
  // given
  const f = await budgetFixture()
  await f.check()
  // when
  const result = await f.finish(async (dir) => {
    const child = new GitMemoryRepo({ dir, agentId: "test" })
    await writeFile(join(dir, "system/100.md"), grown(100, 110))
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
    await writeFile(join(dir, "system/100.md"), grown(100, 119))
    await f.commit("system/200.md", note(219))
  })
  // then
  expect(result?.outcome).toBe("merged")
  expect(result?.reason).toBeUndefined()
  expect(await f.repo.show("HEAD", "system/100.md")).toBe(grown(100, 119))
  expect(await f.repo.show("HEAD", "system/200.md")).toBe(note(219))
  expect(fs.existsSync(f.history)).toBe(false)
  expect((await f.pressure()).status).toBe("active")
})

test.each(["directory", "link", "oversized"])(
  "#given %s history #when reserving and recording #then only oversized regular files move aside without opening",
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
      if (kind === "oversized") {
        const moved = (await readdir(dirname(f.history))).find((name) => name.startsWith("budget-misses.json.invalid-"))
        expect((await lstat(join(dirname(f.history), moved ?? "missing"))).ino).toBe(before.ino)
        expect(await f.pressure()).toEqual({ status: "unchanged_system" })
      } else expect((await lstat(f.history)).ino).toBe(before.ino)
    } finally {
      warn.mockRestore()
      opened.mockRestore()
      read.mockRestore()
    }
  },
)

test.each(["record", "mark", "repair"])(
  "#given a nearly full history #when writing a %s #then the latest tree still fits and blocks pressure",
  async (operation) => {
    // given
    const f = await budgetFixture()
    await f.check()
    await f.finish()
    const [current] = await f.misses()
    const file = { path: "system/", tokens: 1 }
    const older = { ...current, systemTree: "a".repeat(40), files: [file] }
    const records =
      operation === "record" ? [older] : operation === "repair" ? [older, current, null] : [older, current]
    const limit = 256 * 1024
    file.path += "é".repeat(Math.floor((limit - Buffer.byteLength(JSON.stringify(records))) / 2))
    await writeFile(f.history, JSON.stringify(records))
    // when
    if (operation === "record") {
      await f.manual()
      await f.finish()
    } else if (operation === "mark") {
      await deliverDreamBudgetMiss(f.paths, () => undefined)
    } else expect(await f.pressure()).toEqual({ status: "unchanged_system" })
    // then
    expect((await lstat(f.history)).size).toBeLessThanOrEqual(limit)
    expect(await f.misses()).toEqual([operation === "mark" ? { ...current, shown: true } : current])
    expect(await f.pressure()).toEqual({ status: "unchanged_system" })
  },
)

test("#given no budget history #when checking notices #then no scheduler lock directory is needed", async () => {
  // given
  const { identity } = await fixture({ conversationText: null })
  // when
  const done = await deliverDreamBudgetMiss(identity.paths, () => {
    throw new Error("unexpected notice")
  })
  // then
  expect(done).toBe(true)
  expect(fs.existsSync(identity.paths.locks)).toBe(false)
})

test.each([false, true])(
  "#given legacy pending pressure #when deferred=%s #then ordinary promotion still applies",
  async (deferred) => {
    // given
    const f = await budgetFixture()
    await f.check()
    await f.finish()
    await f.manual()
    const { active } = await f.store.readState()
    if (!active) throw new Error("Missing active run")
    const legacy = { runId: "legacy", request: { ...active.request, origin: "pressure" } }
    await writeFile(join(f.paths.reflection, "pending.json"), JSON.stringify(legacy))
    // when
    if (deferred) await f.store.complete(active.runId, "no_changes", { deferPending: true })
    else await f.finish()
    if (deferred) await f.store.promotePending()
    // then
    expect((await f.store.readState()).active).toMatchObject(legacy)
  },
)
