import { afterEach, describe, expect, spyOn, test } from "bun:test"
import * as childProcess from "node:child_process"
import * as fs from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"

import { memoryFiles } from "./memory-files"
import { MemoryPathError } from "./paths"

const undo: (() => void)[] = []
afterEach(() => {
  for (const step of undo.splice(0).reverse()) step()
})

const DIR_LINK = process.platform === "win32" ? "junction" : "dir"

/** A memory folder with one note, and a neighbour that nothing may reach. */
function scratch() {
  const base = fs.realpathSync.native(fs.mkdtempSync(join(tmpdir(), "omo-memory-files-")))
  undo.push(() => fs.rmSync(base, { recursive: true, force: true }))
  const root = join(base, "root")
  const outside = join(base, "outside")
  for (const folder of [join(root, "system"), join(outside, "sub")]) fs.mkdirSync(folder, { recursive: true })
  for (const folder of [join(root, "system"), outside, join(outside, "sub")])
    fs.writeFileSync(join(folder, "note.md"), "old")
  return { root, outside }
}
const tree = (folder: string) =>
  Object.fromEntries(
    fs
      .readdirSync(folder, { recursive: true, encoding: "utf8" })
      .map((name) => name.replaceAll("\\", "/"))
      .sort()
      .map((name) => {
        const path = join(folder, name)
        return [name, fs.statSync(path).isDirectory() ? "folder" : fs.readFileSync(path, "utf8")]
      }),
  )
const NEIGHBOUR = { "note.md": "old", sub: "folder", "sub/note.md": "old" }

/** Built by `cargo build -p omo-memory-file-helper`; the desktop-engine workflow names it on every platform. */
const built = process.env.OMO_MEMORY_FILE_HELPER_TEST_BINARY

const installations: [string, string][] = [["without a helper that starts", join(import.meta.dir, "no-such-helper")]]
if (built !== undefined) installations.push(["with the helper", built])

describe.each(installations)("memoryFiles %s", (_, helper) => {
  test("#given a memory folder #when files are written, moved and removed #then missing folders appear and only the owner can read them", async () => {
    const { root, outside } = scratch()
    const files = memoryFiles(root, helper)

    await files.write(join(root, "reference", "ä b", "new.md"), "텍스트")
    await files.write(join(root, "system", "note.md"), "x")
    await files.move(join(root, "system", "note.md"), join(root, "people", "one.md"))
    expect(tree(root)).toEqual({
      people: "folder",
      "people/one.md": "x",
      reference: "folder",
      "reference/ä b": "folder",
      "reference/ä b/new.md": "텍스트",
      system: "folder",
    })
    if (process.platform !== "win32") {
      const mode = (name: string) => (fs.statSync(join(root, name)).mode & 0o777).toString(8)
      expect([mode("reference/ä b/new.md"), mode("reference"), mode("people")]).toEqual(["600", "700", "700"])
    }

    await files.remove(join(root, "people", "one.md"))
    await files.removeTree(join(root, "reference"))
    expect(tree(root)).toEqual({ people: "folder", system: "folder" })
    expect(tree(outside)).toEqual(NEIGHBOUR)
  })

  test("#given a note that shares its file with another name #when it is written #then the other name keeps its text", async () => {
    const { root, outside } = scratch()
    const note = join(root, "system", "note.md")
    fs.rmSync(note)
    fs.linkSync(join(outside, "note.md"), note)

    await memoryFiles(root, helper).write(note, "new")

    expect(tree(root)).toEqual({ system: "folder", "system/note.md": "new" })
    expect(tree(outside)).toEqual(NEIGHBOUR)
  })

  test.skipIf(process.platform === "win32")(
    "#given a script and a protected note #when they are written #then the script stays executable and the note stays",
    async () => {
      const { root } = scratch()
      const [script, note] = [join(root, "run.sh"), join(root, "system", "note.md")]
      fs.writeFileSync(script, "old", { mode: 0o755 })
      fs.chmodSync(note, 0o400)
      const files = memoryFiles(root, helper)

      await files.write(script, "new")
      expect((fs.statSync(script).mode & 0o777).toString(8)).toBe("700")
      // The superuser may write to anything.
      if (process.getuid?.() !== 0) await expect(files.write(note, "new")).rejects.toBeInstanceOf(Error)
      expect(fs.readdirSync(join(root, "system"))).toEqual(["note.md"])
    },
  )

  test.skipIf(process.platform === "win32")(
    "#given a named pipe in memory #when it is written #then the write ends with an error and the pipe stays",
    async () => {
      const { root } = scratch()
      const pipe = join(root, "system", "pipe.md")
      expect(childProcess.spawnSync("mkfifo", [pipe]).status).toBe(0)

      await expect(memoryFiles(root, helper).write(pipe, "text")).rejects.toBeInstanceOf(Error)

      expect(fs.lstatSync(pipe).isFIFO()).toBe(true)
      expect(fs.readdirSync(join(root, "system")).sort()).toEqual(["note.md", "pipe.md"])
    },
  )

  test("#given a very long name and a folder with a slash at its end #when a file is written and removed #then both work", async () => {
    const { root } = scratch()
    const name = `${"기".repeat(80)}.md`
    const files = memoryFiles(`${root}/`, helper)

    await files.write(join(root, name), "text")
    expect(fs.readFileSync(join(root, name), "utf8")).toBe("text")
    await files.remove(join(root, name))
    expect(fs.readdirSync(root)).toEqual(["system"])
  })

  test("#given a taken name or a missing file #when it is moved or removed #then the caller sees the usual codes", async () => {
    const { root } = scratch()
    const files = memoryFiles(root, helper)

    expect(files.remove(join(root, "system", "gone.md"))).rejects.toMatchObject({ code: "ENOENT" })
    expect(files.move(join(root, "system", "gone.md"), join(root, "a.md"))).rejects.toMatchObject({ code: "ENOENT" })
  })

  test("#given a folder link that leads out #when a file behind it is changed #then nothing changes", async () => {
    const { root, outside } = scratch()
    fs.symlinkSync(outside, join(root, "link"), DIR_LINK)
    const files = memoryFiles(root, helper)

    for (const change of [
      () => files.write(join(root, "link", "note.md"), "new"),
      () => files.move(join(root, "link", "note.md"), join(root, "mine.md")),
      () => files.move(join(root, "system", "note.md"), join(root, "link", "mine.md")),
      () => files.remove(join(root, "link", "note.md")),
      () => files.removeTree(join(root, "link", "sub")),
    ])
      expect(change()).rejects.toBeInstanceOf(MemoryPathError)

    expect(tree(outside)).toEqual(NEIGHBOUR)
    expect(fs.readFileSync(join(root, "system", "note.md"), "utf8")).toBe("old")
  })
})

test("#given no helper that starts #when a file behind a link inside memory is changed #then it is refused too", async () => {
  const { root } = scratch()
  fs.symlinkSync(join(root, "system"), join(root, "alias"), DIR_LINK)

  const change = memoryFiles(root, join(root, "no-such-helper")).write(join(root, "alias", "note.md"), "new")

  expect(change).rejects.toThrow("alias is a link")
  await change.catch(() => undefined)
  expect(fs.readFileSync(join(root, "system", "note.md"), "utf8")).toBe("old")
})

describe.skipIf(built === undefined)("memoryFiles while the folders change", () => {
  test("#given a link inside memory #when a file behind it is changed #then it is changed", async () => {
    const { root } = scratch()
    fs.symlinkSync(join(root, "system"), join(root, "alias"), DIR_LINK)

    await memoryFiles(root, built).write(join(root, "alias", "note.md"), "new")

    expect(fs.readFileSync(join(root, "system", "note.md"), "utf8")).toBe("new")
  })

  type Files = ReturnType<typeof memoryFiles>
  test.each<[string, (files: Files, root: string) => Promise<void>]>([
    ["write", (files, root) => files.write(join(root, "system", "note.md"), "new")],
    ["write of a new file", (files, root) => files.write(join(root, "system", "deep", "er.md"), "new")],
    ["move away", (files, root) => files.move(join(root, "system", "note.md"), join(root, "mine.md"))],
    ["remove", (files, root) => files.remove(join(root, "system", "note.md"))],
    ["removal of a folder", (files, root) => files.removeTree(join(root, "system", "sub"))],
  ])(
    "#given a folder replaced by a link after the checks #when the %s runs #then the neighbour is untouched",
    async (_, change) => {
      const { root, outside } = scratch()
      fs.mkdirSync(join(root, "system", "sub"))
      const spawn = childProcess.spawn
      let swapped = 0
      const spy = spyOn(childProcess, "spawn").mockImplementation(((...args: Parameters<typeof spawn>) => {
        if (swapped++ === 0) {
          fs.renameSync(join(root, "system"), join(root, "before"))
          fs.symlinkSync(outside, join(root, "system"), DIR_LINK)
        }
        return spawn(...args)
      }) as typeof spawn)
      undo.push(() => spy.mockRestore())

      const result = await change(memoryFiles(root, built), root).catch((error: unknown) => error)

      expect(swapped).toBe(1)
      expect(result).toBeInstanceOf(MemoryPathError)
      expect(tree(outside)).toEqual(NEIGHBOUR)
    },
  )
})

test.skipIf(process.platform === "win32")(
  "#given a helper that starts and then ends without an answer #when files are changed #then every change is an error",
  async () => {
    const { root } = scratch()
    const helper = join(root, "..", "helper.sh")
    fs.writeFileSync(helper, "#!/bin/sh\n[ $# = 0 ] && exit 2\nkill -9 $$\n", { mode: 0o755 })
    const files = memoryFiles(root, helper)
    const note = join(root, "system", "note.md")

    await expect(files.write(note, "new")).rejects.toThrow("ended without an answer")
    await expect(files.move(note, join(root, "moved.md"))).rejects.toThrow("ended without an answer")
    await expect(files.remove(note)).rejects.toThrow("ended without an answer")
    expect(tree(root)).toEqual({ system: "folder", "system/note.md": "old" })
  },
)
