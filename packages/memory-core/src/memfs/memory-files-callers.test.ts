import { afterEach, describe, expect, test } from "bun:test"
import {
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  renameSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"

import { GitMemoryRepo } from "../git"
import { restoreWorktreeFromHead } from "../git/worktree-restore"

const bases: string[] = []
afterEach(() => {
  for (const base of bases.splice(0)) rmSync(base, { recursive: true, force: true })
})

/** A folder that stands for something outside of memory, and a place for the memory folder beside it. */
function scratch() {
  const base = realpathSync.native(mkdtempSync(join(tmpdir(), "omo-memory-callers-")))
  bases.push(base)
  const outside = join(base, "outside")
  mkdirSync(outside)
  writeFileSync(join(outside, "note.md"), NOTE)
  const root = join(base, "root")
  const linkSystem = () => symlinkSync(outside, join(root, "system"), process.platform === "win32" ? "junction" : "dir")
  const untouched = () => [readdirSync(outside), readFileSync(join(outside, "note.md"), "utf8")]
  return { root, linkSystem, untouched }
}

const NOTE = "---\ndescription: one\n---\ntext\n"
const UNTOUCHED = [["note.md"], NOTE]

async function repoWithNote(root: string) {
  const repo = new GitMemoryRepo({ dir: root, agentId: "agent" })
  await repo.init({
    seedFiles: [{ relativePath: "system/note.md", content: NOTE }],
    installHooks: () => undefined,
  })
  return repo
}

describe("memory writers while system/ is a link that leads out", () => {
  test("#given a new memory folder #when its first files are written #then it is refused", async () => {
    const { root, linkSystem, untouched } = scratch()
    mkdirSync(root)
    linkSystem()

    await expect(repoWithNote(root)).rejects.toThrow("memory path:")
    expect(untouched()).toEqual(UNTOUCHED)
  })

  test("#given a note at HEAD #when a failed write is undone #then it is refused", async () => {
    const { root, linkSystem, untouched } = scratch()
    const repo = await repoWithNote(root)
    renameSync(join(root, "system"), join(root, "moved"))
    linkSystem()

    await expect(restoreWorktreeFromHead(repo, ["system/note.md"])).rejects.toThrow("memory path:")
    await expect(restoreWorktreeFromHead(repo, ["system/other.md"])).rejects.toThrow("memory path:")
    expect(untouched()).toEqual(UNTOUCHED)
  })
})
