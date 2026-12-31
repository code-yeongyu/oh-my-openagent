import { expect, test } from "bun:test"
import { cpSync, mkdirSync, readFileSync, renameSync, rmSync, utimesSync, writeFileSync } from "node:fs"
import { dirname, join } from "node:path"
import { retainedFixture } from "./retained-recovery.test-support"

test.each([
  "reused name",
  "restored receipt",
  "same-size edit",
  "another attempt",
  "copied repository",
  "moved repository",
  "legacy receipt",
  "identical replacement",
  "timestamp",
])(
  "#given a delivered folder #when testing %s #then only a new saved version or location is reported",
  async (change) => {
    const f = await retainedFixture()
    const first = f.save("same", "version A")
    const folder = join(f.kept, "same")
    const receipt = join(folder, "notified.json")
    await f.start()
    expect(f.notices).toHaveLength(1)
    let next = f
    if (change === "copied repository" || change === "moved repository") {
      next = await retainedFixture()
      rmSync(next.repo, { recursive: true })
      mkdirSync(dirname(next.repo), { recursive: true })
      if (change === "moved repository") renameSync(f.repo, next.repo)
      else cpSync(f.repo, next.repo, { recursive: true })
    } else if (change === "reused name" || change === "restored receipt") {
      const old = readFileSync(receipt)
      rmSync(folder, { recursive: true })
      f.save("same", change === "reused name" ? "version B" : "version A")
      if (change === "restored receipt") writeFileSync(receipt, old)
      writeFileSync(join(f.kept, "+notified"), '"same"\n')
    } else if (change === "another attempt") {
      mkdirSync(join(folder, "later"))
      writeFileSync(join(folder, "later", "idea.md"), "Later save")
    } else if (change === "legacy receipt") writeFileSync(receipt, JSON.stringify({ status: "consumed" }))
    else if (change === "timestamp") utimesSync(first, 1, 1)
    else if (change === "same-size edit") writeFileSync(first, "version B")
    next.notices.length = 0
    for (let i = 0; i < 3; i++) {
      if (change === "identical replacement") {
        writeFileSync(first + ".new", "version A")
        renameSync(first + ".new", first)
      }
      await next.start()
    }
    const same = change === "identical replacement" || change === "timestamp"
    expect(next.notices).toHaveLength(same ? 0 : 1)
    if (!same) expect(next.notices[0]).toContain(join(next.kept, "same"))
  },
)
