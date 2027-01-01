import { afterEach, expect, spyOn, test } from "bun:test"
import { execFileSync } from "node:child_process"
import {
  appendFileSync,
  closeSync,
  openSync,
  readFileSync,
  readdirSync,
  realpathSync,
  renameSync,
  unlinkSync,
  writeFileSync,
} from "node:fs"
import { join } from "node:path"
import * as fs from "@oh-my-opencode/memory-core/fs"
import { GitMemoryRepo } from "@oh-my-opencode/memory-core"
import { cleanupFinalizationFixtures, finalizationFixture } from "./run-finalization.test-support"
import { notifyRetainedCopies } from "./retained-notice"

afterEach(cleanupFinalizationFixtures)

for (const late of [true, false]) {
  test(`#given a reflection replaced a note #when starting ${late ? "after a late editor save" : "normally"} #then only the edited copy needs attention`, async () => {
    // given
    const path = "reference/card.md"
    const original = "---\ndescription: Card\n---\nOriginal line.\n"
    let fd: number | undefined
    try {
      const { repo } = await finalizationFixture(true, {
        kind: "reflection",
        seedFiles: { [path]: original },
        async commit(dir) {
          const child = new GitMemoryRepo({ dir, agentId: "fixture" })
          const parent = execFileSync("git", ["rev-parse", "--path-format=absolute", "--git-common-dir"], {
            cwd: dir,
            encoding: "utf8",
          }).trim()
          fd = openSync(join(parent, "..", path), "a")
          writeFileSync(join(dir, path), original + "New line.\n")
          await child.commitWrite([path], "Append", { agentId: "fixture", authorName: "Fixture" })
        },
      })
      const folder = realpathSync(join(repo.dir, ".git", "omo-kept", "run-1"))
      const saved = readdirSync(folder, { recursive: true, encoding: "utf8" }).find((name) => name.endsWith("card.md"))
      if (!saved || fd === undefined) throw Error("Missing original")
      // when
      if (late) writeFileSync(fd, "Late save.\n")
      else writeFileSync(join(repo.dir, path), original + "Another edit.\n")
      const messages: string[] = []
      for (let start = 0; start < 2; start++)
        await notifyRetainedCopies(
          repo.dir,
          {
            notify(text) {
              messages.push(text)
            },
          },
          () => true,
          true,
        )
      // then
      expect(messages).toHaveLength(late ? 1 : 0)
      if (late) {
        expect(messages[0]).toContain(join(folder, saved))
        expect(messages[0]).toContain(path)
        expect(messages[0]).toMatch(/changed|edited/i)
      }
    } finally {
      if (fd !== undefined) closeSync(fd)
    }
  })
}

test("#given four edited copies #when starting #then every saved path is named before recording delivery", async () => {
  // given
  const { retainedFixture } = await import("./retained-recovery.test-support")
  const { mkdirSync } = await import("node:fs")
  const f = await retainedFixture()
  const id = "12345678-1234-4234-8234-123456789abc"
  const copies = ["one", "two", "three", "four"].map((run) => {
    const folder = join(f.kept, run, id + ".1")
    mkdirSync(folder, { recursive: true })
    writeFileSync(join(f.kept, run, id + ".json"), JSON.stringify([["card.md", "a".repeat(64)]]))
    const copy = join(folder, "card.md")
    writeFileSync(copy, "Late save.\n")
    return copy
  })
  // when
  await f.start()
  // then
  for (const copy of copies) expect(f.notices.join("\n")).toContain(copy)
})

async function createdNote() {
  const path = "system/fresh.md"
  const original = "---\ndescription: Schedule\n---\nFriday meeting.\n"
  const { repo } = await finalizationFixture(true, {
    kind: "reflection",
    seedFiles: {},
    async commit(dir) {
      writeFileSync(join(dir, path), original)
      await new GitMemoryRepo({ dir, agentId: "fixture" }).commitWrite([path], "New note", {
        agentId: "fixture",
        authorName: "Fixture",
      })
    },
  })
  // The notice names real paths. A macOS temporary folder is reached through a link.
  const folder = realpathSync(join(repo.dir, ".git", "omo-kept", "run-1"))
  const saved = readdirSync(folder, { recursive: true, encoding: "utf8" }).find((name) => name.endsWith("fresh.md"))
  if (!saved) throw Error("Missing saved note")
  const copy = join(folder, saved)
  const live = join(repo.dir, path)
  const notices: string[] = []
  const start = () =>
    notifyRetainedCopies(
      repo.dir,
      {
        notify(text) {
          notices.push(text)
        },
      },
      () => true,
      true,
    )
  const replace = (body: string) => {
    writeFileSync(live + ".new", body)
    renameSync(live + ".new", live)
  }
  return { path, original, live, copy, start, replace, notices }
}

test("#given a new reflection note #when edited in place twice #then neither start warns about the same file", async () => {
  const { live, start, notices } = await createdNote()
  appendFileSync(live, "Bring notes.\n")
  await start()
  appendFileSync(live, "Meet at noon.\n")
  await start()
  expect(notices).toEqual([])
})

test("#given an in-place edit #when an editor replaces the note and keeps every line #then later edits are quiet", async () => {
  const { original, live, start, replace, notices } = await createdNote()
  appendFileSync(live, "Bring notes.\n")
  replace("Meet at noon.\nBring notes.\n" + original)
  await start()
  appendFileSync(live, "Room 4.\n")
  await start()
  expect(notices).toEqual([])
})

test.each(["one occurrence", "a whole line", "the note"])(
  "#given an in-place edit #when the editor removes %s #then name the note and the changed copy once",
  async (removed) => {
    const { path, original, live, copy, start, replace, notices } = await createdNote()
    const line = "Bring notes.\n"
    appendFileSync(copy, line.repeat(2))
    expect(readFileSync(copy, "utf8")).toBe(original + line.repeat(2))
    if (removed === "the note") unlinkSync(live)
    else replace(original + (removed === "one occurrence" ? line : "") + "Meet at noon.\n")
    await start()
    await start()
    expect(notices).toHaveLength(1)
    expect(notices[0]).toContain(copy)
    expect(notices[0]?.replace(copy, "")).toContain(path)
  },
)

test("#given an unchanged saved copy #when the note is replaced and then deleted #then both starts stay quiet", async () => {
  const { live, start, replace, notices } = await createdNote()
  replace("Thursday meeting.\n")
  await start()
  unlinkSync(live)
  await start()
  expect(notices).toEqual([])
})

test("#given a new note #when an in-place edit races the startup comparison #then the shared file stays quiet", async () => {
  const { live, copy, start, notices } = await createdNote()
  appendFileSync(live, "Meet at noon.\n")
  const read = fs.readFile
  const duringRead = spyOn(fs, "readFile").mockImplementation((async (file: string, ...args: []) => {
    const bytes = await read(file, ...args)
    if (file === copy) writeFileSync(live, "Meet at two.\n")
    return bytes
  }) as typeof read)
  try {
    await start()
    expect(readFileSync(live, "utf8")).toBe("Meet at two.\n")
    expect(notices).toEqual([])
  } finally {
    duringRead.mockRestore()
  }
})
