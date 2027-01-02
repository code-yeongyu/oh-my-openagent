import { afterEach, beforeEach, describe, expect, test } from "bun:test"
import { spawn } from "node:child_process"
import { once } from "node:events"
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { dirname, join } from "node:path"
import { createInterface } from "node:readline"
import { removeTree } from "../../../test-support/remove-tree"
import { pruneClaudeCode } from "../claude-code-prune"

const PACKAGE = "@anthropic-ai/claude-agent-sdk-win32-x64"
let root: string

function provision(directory: string, sdkVersion: string): void {
  mkdirSync(join(root, directory), { recursive: true })
  writeFileSync(
    join(root, directory, "claude-code-pin.json"),
    JSON.stringify({ name: PACKAGE, version: sdkVersion, integrity: "sha512-x" }),
  )
}

const executable = (sdkVersion: string) =>
  join(
    root,
    "claude-code",
    PACKAGE.replace("/", "+"),
    sdkVersion,
    process.platform === "win32" ? "claude.exe" : "claude",
  )

function download(...sdkVersions: string[]): void {
  for (const version of sdkVersions) {
    mkdirSync(dirname(executable(version)), { recursive: true })
    writeFileSync(executable(version), version)
  }
}

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "omo-claude-code-prune-"))
})

afterEach(() => removeTree(root))

describe("pruneClaudeCode", () => {
  test("#given copies pinned by the current, a retained and a half-pruned runtime #when pruning #then only the copy no runtime pins is removed", () => {
    // given
    provision("5.1.213", "0.3.355")
    provision("5.1.212", "0.3.354")
    provision(".prune-5.1.200-1", "0.3.353")
    download("0.3.352", "0.3.353", "0.3.354", "0.3.355")
    // when
    const failed = pruneClaudeCode(join(root, "5.1.213"))
    // then
    expect(failed).toEqual([])
    expect(existsSync(dirname(executable("0.3.352")))).toBe(false)
    for (const kept of ["0.3.353", "0.3.354", "0.3.355"]) expect(existsSync(executable(kept))).toBe(true)
  })

  test("#given a runtime whose pin cannot be read #when pruning #then nothing is removed", () => {
    // given
    provision("5.1.213", "0.3.355")
    provision("5.1.212", "0.3.354")
    writeFileSync(join(root, "5.1.212", "claude-code-pin.json"), "{")
    download("0.3.354", "0.3.355")
    // when
    const failed = pruneClaudeCode(join(root, "5.1.213"))
    // then
    expect(failed).toEqual([])
    expect(existsSync(executable("0.3.354"))).toBe(true)
  })

  test("#given nothing was downloaded #when pruning #then it reports nothing", () => {
    provision("5.1.213", "0.3.355")
    expect(pruneClaudeCode(join(root, "5.1.213"))).toEqual([])
  })

  test.skipIf(process.platform !== "win32")(
    "#given an unpinned copy that still runs on Windows #when pruning #then it stays until it exits",
    async () => {
      // given
      provision("5.1.213", "0.3.355")
      download("0.3.352")
      copyFileSync(process.execPath, executable("0.3.352"))
      const child = spawn(executable("0.3.352"), ["-e", 'process.stdin.resume(); console.log("ready")'], {
        windowsHide: true,
      })
      const closed = once(child, "close")
      try {
        await createInterface({ input: child.stdout })[Symbol.asyncIterator]().next()
        // when
        const failed = pruneClaudeCode(join(root, "5.1.213"))
        // then
        expect(failed).toEqual([])
        expect(existsSync(executable("0.3.352"))).toBe(true)
      } finally {
        child.kill()
        await closed
      }
      expect(pruneClaudeCode(join(root, "5.1.213"))).toEqual([])
      expect(existsSync(executable("0.3.352"))).toBe(false)
    },
  )
})
