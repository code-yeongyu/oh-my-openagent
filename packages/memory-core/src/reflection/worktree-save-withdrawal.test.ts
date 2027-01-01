import { afterEach, expect, spyOn, test } from "bun:test"
import { existsSync, unlinkSync, writeFileSync } from "node:fs"
import { join } from "node:path"

import { renameWithContentionRetry } from "../fs/rename-contention"
import * as fs from "../fs/resilient"
import { cleanupLinkFixtures, git, read } from "./completion-links.test-support"
import { a, b, z, before, after, setup } from "./worktree-save.test-support"

afterEach(cleanupLinkFixtures)

const paths = [a, b, z]
for (const [index, blocked] of paths.entries()) {
  test(`#given an editor blocking move ${index + 1} of 3 #when Windows keeps returning EPERM #then withdraw the dream and allow a later run`, async () => {
    const { root, tree, run } = await setup("append-three")
    const rename = fs.rename
    let attempts = 0
    const moved: string[] = []
    const spy = spyOn(fs, "rename").mockImplementation(async (from, to, admit) => {
      const path = paths.find((path) => join(root, path) === from)
      if (path !== blocked) {
        await rename(from, to, admit)
        if (path) moved.push(path)
        return
      }
      return renameWithContentionRetry(from, to, {
        platform: "win32",
        admit,
        rename: async () => {
          attempts++
          throw Object.assign(new Error("Editor holds the file open"), { code: "EPERM" })
        },
        sleep: async () => {},
      })
    })
    try {
      expect(await run()).toEqual({ outcome: "no_changes", reason: "stale_dream" })
    } finally {
      spy.mockRestore()
    }
    expect(attempts).toBeGreaterThan(1)
    expect(moved).toEqual(paths.slice(0, index))
    expect(await git(root, "rev-parse", "HEAD")).toBe(tree.baseSha)
    expect(await git(root, "status", "--porcelain")).toBe("")
    for (const path of paths) expect(await read(root, path)).toBe(before)
    expect((await run({}, "later-dream")).outcome).toBe("merged")
    for (const path of paths) expect(await read(root, path)).toBe(before + "Extra.\n")
  })
}

test.each(["edits", "deletes"] as const)(
  "#given two copies of a line #when another writer %s the second while the first is set aside #then withdraw and keep the first",
  async (action) => {
    const { root, tree, run } = await setup("cut")
    let changed = false
    const result = await run({
      afterPublicationWrite() {
        if (changed || existsSync(join(root, a))) return
        changed = true
        if (action === "edits") writeFileSync(join(root, b), after)
        else unlinkSync(join(root, b))
      },
    })
    expect(changed).toBe(true)
    expect(result).toEqual({ outcome: "no_changes", reason: "stale_dream" })
    expect(await git(root, "rev-parse", "HEAD")).toBe(tree.baseSha)
    expect(await git(root, "diff", "--cached", "--name-only")).toBe("")
    expect(await read(root, a)).toBe(before)
    if (action === "edits") expect(await read(root, b)).toBe(after)
    else expect(existsSync(join(root, b))).toBe(false)
  },
)
