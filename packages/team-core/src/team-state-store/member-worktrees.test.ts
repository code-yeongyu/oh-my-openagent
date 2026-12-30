import { afterEach, beforeEach, describe, expect, test } from "bun:test"
import { existsSync } from "node:fs"
import { mkdir, mkdtemp, rename, rm, symlink, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import path from "node:path"

import { removeMemberWorktrees } from "./member-worktrees"

describe("removeMemberWorktrees", () => {
  let root: string
  beforeEach(async () => {
    root = await mkdtemp(path.join(tmpdir(), "omo-member-worktrees-"))
  })
  afterEach(() => rm(root, { recursive: true, force: true }))

  const member = async (...segments: string[]) => {
    const worktreePath = path.join(root, ...segments)
    const worktreeCreated = await mkdir(worktreePath, { recursive: true })
    return { worktreePath, ...(worktreeCreated === undefined ? {} : { worktreeCreated }) }
  }

  test("#given another team's directory under the parent the first team made #when the first team goes #then the other's file stays", async () => {
    const first = await member("wt", "a")
    const second = await member("wt", "b")
    await writeFile(path.join(second.worktreePath, "uncommitted.txt"), "work")

    expect(await removeMemberWorktrees([first])).toEqual([first.worktreePath])

    expect(existsSync(first.worktreePath)).toBe(false)
    expect(existsSync(path.join(second.worktreePath, "uncommitted.txt"))).toBe(true)
  })

  test("#given a directory that existed before the team #when the team goes #then it stays", async () => {
    const own = path.join(root, "mine")
    await mkdir(own)
    await writeFile(path.join(own, "notes.txt"), "mine")

    expect(await removeMemberWorktrees([await member("mine")])).toEqual([])

    expect(existsSync(path.join(own, "notes.txt"))).toBe(true)
  })

  test("#given two members under one created parent #when the team goes #then nothing it made is left", async () => {
    const members = [await member("wt", "deep", "a"), await member("wt", "deep", "b")]

    await removeMemberWorktrees(members)

    expect(existsSync(path.join(root, "wt"))).toBe(false)
    expect(existsSync(root)).toBe(true)
  })

  test("#given the created parent was replaced by a link #when the team goes #then nothing behind the link is touched", async () => {
    const mine = await member("wt", "a")
    await rename(path.join(root, "wt"), path.join(root, "moved"))
    await mkdir(path.join(root, "elsewhere", "a"), { recursive: true })
    await writeFile(path.join(root, "elsewhere", "a", "note.txt"), "foreign")
    await symlink(path.join(root, "elsewhere"), path.join(root, "wt"), "junction")

    expect(await removeMemberWorktrees([mine])).toEqual([])

    expect(existsSync(path.join(root, "elsewhere", "a", "note.txt"))).toBe(true)
  })

  test("#given a record that cannot be right #when the team goes #then nothing is removed", async () => {
    const { worktreePath } = await member("kept")
    const relative = path.relative(process.cwd(), worktreePath)

    for (const record of [
      { worktreePath, worktreeCreated: "" },
      { worktreePath: relative, worktreeCreated: relative },
      { worktreePath: "a", worktreeCreated: "." },
      { worktreePath, worktreeCreated: path.join(root, "other") },
      { worktreePath, worktreeCreated: path.join(worktreePath, "inner") },
    ])
      expect(await removeMemberWorktrees([record])).toEqual([])

    expect(existsSync(worktreePath)).toBe(true)
  })

  test("#given a directory whose name begins with two dots #when the team goes #then it is removed like any other", async () => {
    await removeMemberWorktrees([await member("wt", "..cache")])

    expect(existsSync(path.join(root, "wt"))).toBe(false)
  })
})
