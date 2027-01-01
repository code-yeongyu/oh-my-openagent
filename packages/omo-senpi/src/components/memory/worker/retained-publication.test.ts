import { afterEach, expect, test } from "bun:test"
import { execFileSync } from "node:child_process"
import { closeSync, openSync, readdirSync, writeFileSync } from "node:fs"
import { join } from "node:path"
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
      const folder = join(repo.dir, ".git", "omo-kept", "run-1")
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
