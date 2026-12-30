import { afterEach, beforeEach, describe, expect, test } from "bun:test"
import { existsSync } from "node:fs"
import { mkdir, mkdtemp, rename, rm, symlink, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import path from "node:path"

import { removeMemberWorktrees } from "./member-worktrees"

describe("removeMemberWorktrees", () => {
  let root: string
  const at = (...segments: string[]) => path.join(root, ...segments)
  const member = async (...segments: string[]) => {
    const worktreeCreated = await mkdir(at(...segments), { recursive: true })
    return { worktreePath: at(...segments), ...(worktreeCreated === undefined ? {} : { worktreeCreated }) }
  }
  beforeEach(async () => {
    root = await mkdtemp(path.join(tmpdir(), "omo-member-worktrees-"))
  })
  afterEach(() => rm(root, { recursive: true, force: true }))

  test("#given another team's directory under the parent the first team made #when the first team goes #then the other's file stays", async () => {
    const first = await member("wt", "a")
    await member("wt", "b")
    await writeFile(at("wt", "b", "uncommitted.txt"), "work")

    expect(await removeMemberWorktrees([first])).toEqual({ removed: [at("wt", "a")], kept: [], errors: [] })

    expect(existsSync(at("wt", "a"))).toBe(false)
    expect(existsSync(at("wt", "b", "uncommitted.txt"))).toBe(true)
  })

  test("#given a directory made without parents #when the team goes #then it goes with its contents", async () => {
    const only = await member("a")
    await writeFile(at("a", "scratch.txt"), "scratch")

    expect(await removeMemberWorktrees([only])).toEqual({ removed: [at("a")], kept: [], errors: [] })

    expect(existsSync(at("a"))).toBe(false)
  })

  test("#given files in a directory made together with its parent #when the team goes #then they stay and the directory is named", async () => {
    const nested = await member("wt", "a")
    await writeFile(at("wt", "a", "result.txt"), "result")

    expect(await removeMemberWorktrees([nested])).toEqual({ removed: [], kept: [at("wt", "a")], errors: [] })

    expect(existsSync(at("wt", "a", "result.txt"))).toBe(true)
  })

  test("#given a directory that existed before the team #when the team goes #then it stays", async () => {
    await mkdir(at("mine"))

    expect(await removeMemberWorktrees([await member("mine")])).toEqual({ removed: [], kept: [], errors: [] })

    expect(existsSync(at("mine"))).toBe(true)
  })

  test("#given empty directories of two members under one made parent #when the team goes #then nothing it made is left", async () => {
    await removeMemberWorktrees([await member("wt", "deep", "a"), await member("wt", "deep", "b")])

    expect(existsSync(at("wt"))).toBe(false)
    expect(existsSync(root)).toBe(true)
  })

  test("#given the made parent was replaced by a link #when the team goes #then nothing behind the link is touched", async () => {
    const mine = await member("wt", "a")
    await rename(at("wt"), at("moved"))
    await mkdir(at("elsewhere", "a"), { recursive: true })
    await writeFile(at("elsewhere", "a", "note.txt"), "foreign")
    await symlink(at("elsewhere"), at("wt"), "junction")

    await removeMemberWorktrees([mine])

    expect(existsSync(at("elsewhere", "a", "note.txt"))).toBe(true)
  })

  test("#given a record that cannot be right #when the team goes #then nothing is removed", async () => {
    await member("kept", "inner")
    const worktreePath = at("kept", "inner")

    for (const worktreeCreated of [
      "",
      ".",
      "kept",
      at("other"),
      at("kept", "inner", "below"),
      [root, "kept", "..", "kept"].join(path.sep),
    ])
      expect((await removeMemberWorktrees([{ worktreePath, worktreeCreated }])).removed).toEqual([])

    expect(existsSync(worktreePath)).toBe(true)
  })

  test("#given a damaged record that only resolves to a real directory #when the team goes #then that directory stays", async () => {
    await mkdir(at("own"))
    await writeFile(at("own", "note.txt"), "foreign")
    const worktreePath = [root, "missing", "..", "own"].join(path.sep)

    expect(await removeMemberWorktrees([{ worktreePath, worktreeCreated: at("own") }])).toEqual({
      removed: [],
      kept: [worktreePath],
      errors: [],
    })

    expect(existsSync(at("own", "note.txt"))).toBe(true)
  })

  test("#given the made parent was replaced by a link #when the team goes #then not even an empty directory behind it goes", async () => {
    const mine = await member("wt", "a")
    await rename(at("wt"), at("moved"))
    await mkdir(at("elsewhere", "a"), { recursive: true })
    await symlink(at("elsewhere"), at("wt"), "junction")

    expect((await removeMemberWorktrees([mine])).kept).toEqual([mine.worktreePath])

    expect(existsSync(at("elsewhere", "a"))).toBe(true)
  })

  test("#given a member path that ends in a dot #when the team goes #then the made directories go", async () => {
    const worktreePath = at("wt", "a") + path.sep + "."
    const worktreeCreated = await mkdir(worktreePath, { recursive: true })

    expect((await removeMemberWorktrees([{ worktreePath, worktreeCreated }])).removed).toEqual([worktreePath])

    expect(existsSync(at("wt"))).toBe(false)
  })

  test("#given a link to a file in place of the made parent #when the team goes #then nothing fails and nothing goes", async () => {
    const mine = await member("wt", "a")
    await rename(at("wt"), at("moved"))
    await writeFile(at("plain.txt"), "foreign")
    await symlink(at("plain.txt"), at("wt"), "file")

    expect(await removeMemberWorktrees([mine])).toEqual({ removed: [], kept: [mine.worktreePath], errors: [] })

    expect(existsSync(at("plain.txt"))).toBe(true)
  })

  test("#given the first member made the parent and the second did not #when they go in either order #then the parent goes too", async () => {
    for (const order of [(m: unknown[]) => m, (m: unknown[]) => [...m].reverse()]) {
      const members = [await member("wt", "a"), await member("wt", "b")]
      await removeMemberWorktrees(order(members) as typeof members)
      expect(existsSync(at("wt"))).toBe(false)
    }
  })

  test("#given the first member fails #when the team is deleted #then nothing after it goes; a rollback goes on", async () => {
    const failing = { worktreePath: at("a\0b"), worktreeCreated: at("a\0b") }
    const later = await member("later")
    await writeFile(at("later", "note.txt"), "work")

    expect((await removeMemberWorktrees([failing, later], { stopOnError: true })).errors).toHaveLength(1)
    expect(existsSync(at("later", "note.txt"))).toBe(true)

    const rollback = await removeMemberWorktrees([failing, later])
    expect(rollback.errors).toHaveLength(1)
    expect(rollback.removed).toEqual([later.worktreePath])
  })
})
