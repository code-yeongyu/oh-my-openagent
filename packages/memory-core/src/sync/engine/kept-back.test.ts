import { describe, expect, test } from "bun:test"
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"

import { SyncJournal } from "./journal"
import { describeKeptBack } from "./kept-back"
import { keptBackReason, printablePath } from "./kept-back-copy"

describe("what a person reads about files kept back by their name (#15912)", () => {
  test("#given several files kept back for different rules #when described #then each name carries its own rule", () => {
    const files = [
      { path: "CON.md", rule: "reserved-device-name" },
      { path: "link.md", rule: "symlink" },
    ] as const
    const { reason } = describeKeptBack(files)
    for (const { path, rule } of files) expect(reason).toContain(`${path} (${keptBackReason(rule)})`)
  })

  test("#given a name with control and bidi characters #when described #then the notice shows them escaped, never raw", () => {
    const path = "bell\u0007\u202Eevil\u001b[2J.md"
    const { reason } = describeKeptBack([{ path, rule: "forbidden-code-point" }])
    expect(reason).toContain(printablePath(path))
    expect(/[\u0007\u001b\u202E]/u.test(reason)).toBe(false)
    expect(printablePath("a\\u{7}b")).toBe("a\\\\u{7}b")
  })
})

describe("the engine's kept-back record read back", () => {
  async function stateWith(keptBack: unknown) {
    const gitDir = await mkdtemp(join(tmpdir(), "kept-back-state-"))
    try {
      await mkdir(join(gitDir, "omo-sync"), { recursive: true })
      await writeFile(join(gitDir, "omo-sync", "state.json"), JSON.stringify({ keptBack }))
      return (await new SyncJournal(gitDir).state()).keptBack
    } finally {
      await rm(gitDir, { recursive: true, force: true })
    }
  }

  test("#given a record a newer build wrote with a rule this build cannot name #when read #then it reads as none, never as a file with no reason", async () => {
    expect(await stateWith({ files: [{ path: "x.md", rule: "from-a-newer-build" }], since: 1 })).toBeNull()
  })

  test("#given partial or empty records #when read #then none is trusted", async () => {
    expect(await stateWith({ files: [{ path: "CON.md", rule: "reserved-device-name" }] })).toBeNull()
    expect(await stateWith({ files: [], since: 1 })).toBeNull()
  })

  test("#given a record this build wrote #when read #then its files and time come back", async () => {
    const kept = { files: [{ path: "CON.md", rule: "reserved-device-name" }], since: 7 } as const
    expect(await stateWith(kept)).toEqual(kept)
  })
})
