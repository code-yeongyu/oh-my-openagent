import { afterEach, describe, expect, test } from "bun:test"
import { existsSync, mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync } from "node:fs"
import { tmpdir } from "node:os"
import { join, win32 } from "node:path"

import type { TableScenario } from "../expectation"
import { createRecorder } from "./recorder"
import { memoryRootName, syncPorts } from "./sync"

// The ownership trace names each notice and decision under `<memory-root>`. The product resolves a named repository to
// its canonical path (memoryRepoAt's realpath), while the scenario's home is spelled as the temp dir hands it out: on a
// Windows runner the 8.3 short name `C:\Users\RUNNER~1\...` against the long `C:\Users\runneradmin\...` the realpath
// returns, in backslashes. A directory reached through a symlink is the same two-spellings case on any platform.

const NAMED: TableScenario = {
  id: "sync.ownership.setAside/records-the-named-memory",
  row: "sync.ownership.setAside",
  kind: "effect",
  input: {},
  given: [{ port: "fs", state: { notices: { b: { files: 5 } } } }],
  expect: [],
}

let scratch: string | undefined
afterEach(() => {
  if (scratch !== undefined) rmSync(scratch, { recursive: true, force: true })
  scratch = undefined
})

describe("the sync fake's ownership trace", () => {
  test("#given a home spelled through an alias of its real directory #when the named memory's choice is recorded #then the trace names it under the memory root and the decision lands there", async () => {
    scratch = realpathSync(mkdtempSync(join(tmpdir(), "sdk-parity-sync-fake-")))
    const real = join(scratch, "real")
    const alias = join(scratch, "alias")
    mkdirSync(join(real, "home", ".omo"), { recursive: true })
    symlinkSync(real, alias, "dir")
    const home = join(alias, "home")
    const recorder = createRecorder(NAMED)
    const { ownership } = syncPorts(recorder, home)

    const repo = await ownership.repoAt(join(home, ".omo", "memory", "agents", "b", "repo"))
    if (repo === null) throw new Error("the named memory repository did not resolve")
    const decided = await ownership.decide(repo, "acct-1", "set_aside", 5)

    expect(decided.kind).toBe("recorded")
    expect(recorder.calls()).toEqual([
      { port: "fs", op: "read", args: { path: "<memory-root>/agents/b/repo/.git/omo-sync-undecided.json" } },
      { port: "fs", op: "write", args: { path: "<memory-root>/agents/b/repo/.git/omo-sync-ownership.json" } },
    ])
    expect(
      existsSync(join(real, "home", ".omo", "memory", "agents", "b", "repo", ".git", "omo-sync-ownership.json")),
    ).toBe(true)
  })

  describe("#given a Windows memory root under the runner's 8.3 temp dir", () => {
    const root = "C:\\Users\\RUNNER~1\\AppData\\Local\\Temp\\omo-test-run-X\\sdk-parity-fakes-1\\home\\.omo\\memory"
    const longRoot = root.replace("RUNNER~1", "runneradmin")
    const canonical = (path: string) => path.replace("\\RUNNER~1\\", "\\runneradmin\\")

    test.each([
      ["a path joined from the root", `${root}\\agents\\a\\repo\\.git\\omo-sync-ownership.json`],
      ["the canonical path the product resolved", `${longRoot}\\agents\\b\\repo\\.git\\omo-sync-ownership.json`],
    ])("#when %s is named #then it reads under the memory root in forward slashes", (_, path) => {
      const id = path.includes("\\agents\\a\\") ? "a" : "b"

      expect(memoryRootName(root, path, win32, canonical)).toBe(
        `<memory-root>/agents/${id}/repo/.git/omo-sync-ownership.json`,
      )
    })

    test("#when a path outside the memory root is named #then the escape stays visible", () => {
      expect(memoryRootName(root, "C:\\Users\\runneradmin\\elsewhere\\repo", win32, canonical)).toStartWith(
        "<memory-root>/../",
      )
    })
  })
})
