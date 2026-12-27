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
import { watch } from "node:fs/promises"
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

describe("a write that is killed midway", () => {
  /** Resolves once a file beside the note appears; watching starts before `start` runs. */
  async function killedOnceStaged(folder: string, start: () => Bun.Subprocess) {
    const events = watch(folder)[Symbol.asyncIterator]()
    let event = events.next()
    const writer = start()
    while (!readdirSync(folder).some((name) => name.includes(".omo-"))) {
      await event
      event = events.next()
    }
    writer.kill("SIGKILL")
    await writer.exited
    await events.return?.()
  }

  const built = process.env.OMO_MEMORY_FILE_HELPER_TEST_BINARY
  const direct = `
    import fsp from "node:fs/promises"
    import { syncBuiltinESMExports } from "node:module"
    fsp.rename = () => new Promise(() => setInterval(() => {}, 1 << 30))
    syncBuiltinESMExports()
    const { memoryFiles } = await import(${JSON.stringify(join(import.meta.dir, "memory-files.ts"))})
    await memoryFiles(process.argv[1], process.argv[1] + "/no-such-helper").write(process.argv[1] + "/system/note.md", "unfinished")
  `
  const writers: [string, (root: string) => Bun.Subprocess][] = [
    [
      "without the helper",
      (root) => Bun.spawn([process.execPath, "-e", direct, root], { stdio: ["ignore", "ignore", "inherit"] }),
    ],
  ]
  if (built !== undefined)
    writers.push([
      "with the helper",
      (root) => {
        const writer = Bun.spawn([built, "write", "--root", root, "system/note.md", "100"], {
          stdin: "pipe",
          stdout: "ignore",
        })
        writer.stdin.write("unfinished")
        writer.stdin.flush()
        return writer
      },
    ])

  test.each(writers)(
    "#given a write killed midway %s #when memory is saved again #then the leftover is gone and the save lands",
    async (_, start) => {
      const { root } = scratch()
      const repo = await repoWithNote(root)
      await killedOnceStaged(join(root, "system"), () => start(root))
      const [leftover] = readdirSync(join(root, "system")).filter((name) => name !== "note.md")
      expect(leftover).toMatch(/^\.note\.md\.omo-\d+-[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$/)
      expect(readFileSync(join(root, "system", "note.md"), "utf8")).toBe(NOTE)

      writeFileSync(join(root, "system", "other.md"), NOTE)
      await repo.commitWrite(["system/other.md"], "save", { agentId: "agent", authorName: "Agent" })

      expect(readdirSync(join(root, "system")).sort()).toEqual(["note.md", "other.md"])
      expect((await repo.status()).trim()).toBe("")
    },
  )
})
