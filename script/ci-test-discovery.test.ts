import { afterEach, describe, expect, spyOn, test } from "bun:test"
import * as fs from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { discoverTestFiles } from "./ci-test-discovery"

const { mkdirSync, mkdtempSync, rmSync, writeFileSync } = fs
const originalCwd = process.cwd()
let root = ""

afterEach(() => {
  process.chdir(originalCwd)
  if (root) rmSync(root, { recursive: true, force: true })
})

describe("discoverTestFiles", () => {
  // The Windows root shard died here when cargo removed target/debug/deps/rmeta* while a test listed the files.
  for (const step of ["realpathSync", "readdirSync"] as const) {
    test(`a directory removed before ${step} reads it is left out`, () => {
      root = mkdtempSync(join(tmpdir(), "ci-test-discovery-"))
      mkdirSync(join(root, "gone"))
      mkdirSync(join(root, "kept"))
      writeFileSync(join(root, "kept", "a.test.ts"), "")
      writeFileSync(join(root, "bunfig.toml"), "[test]\npathIgnorePatterns = []\n")
      process.chdir(root)
      const original = fs[step]
      const spy = spyOn(fs, step).mockImplementation(((path: fs.PathLike, options?: never) => {
        if (path === "gone") rmSync(join(root, "gone"), { recursive: true, force: true })
        return original(path, options)
      }) as typeof original)
      try {
        expect([...discoverTestFiles("bunfig.toml")]).toEqual(["kept/a.test.ts"])
        expect(fs.existsSync("gone")).toBe(false)
      } finally {
        spy.mockRestore()
      }
    })
  }
})
