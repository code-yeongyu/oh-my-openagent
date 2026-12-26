import { afterEach, beforeEach, describe, expect, test } from "bun:test"
import { existsSync, lstatSync, mkdirSync, mkdtempSync, realpathSync, symlinkSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { pruneProvisionedRuntimes } from "../runtime-prune"
import { createProcessSnapshot, isTargetInUse, normalizeComparisonPath } from "../runtime-prune-identity"
import { removeTree } from "../../../test-support/remove-tree"

let root: string

function provision(base: string, ...versions: string[]): void {
  for (const version of versions) {
    mkdirSync(join(base, version), { recursive: true })
    writeFileSync(join(base, version, "omo"), version)
  }
}

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "omo-runtime-prune-id-"))
})

afterEach(() => removeTree(root))

describe("pruneProvisionedRuntimes identity (#17672)", () => {
  if (process.platform !== "win32") {
    test("#given macOS /private/tmp vs /tmp and case folding #when pruning #then the in-use runtime is kept", () => {
      // given
      const macTmpRoot = mkdtempSync(join("/tmp", "omo-prune-darwin-"))
      try {
        provision(macTmpRoot, "5.1.101", "5.1.154", "5.1.167", "5.1.181")
        const realMacRoot = realpathSync(macTmpRoot)
        const aliasedPath = realMacRoot.startsWith("/private/tmp")
          ? realMacRoot.slice("/private".length)
          : `/private${realMacRoot}`
        const running = [`${join(aliasedPath.toUpperCase(), "5.1.154", "omo")} --mode rpc`]
        // when
        const result = pruneProvisionedRuntimes({
          root: macTmpRoot,
          current: "5.1.181",
          platform: "darwin",
          listRunning: () => running,
        })
        // then
        expect(result.removed).toEqual(["5.1.101"])
        expect(result.kept.toSorted()).toEqual(["5.1.154", "5.1.167"])
      } finally {
        removeTree(macTmpRoot)
      }
    })
  }

  test("#given a process whose exe reads .prune-<version>-<pid>/omo (deleted) #when pruning through a symlinked root #then that version is kept", () => {
    // given
    provision(root, "5.1.101", "5.1.154", "5.1.167", "5.1.181")
    const linkDir = join(root, "..", `${root.split(/[\\/]/).at(-1)}-link-deleted`)
    symlinkSync(root, linkDir, "junction")
    try {
      const running = [
        { pid: 4242, command: "/unrelated/argv0", exe: `${join(root, ".prune-5.1.154-99999", "omo")} (deleted)` },
      ]
      // when
      const result = pruneProvisionedRuntimes({
        root: linkDir,
        current: "5.1.181",
        platform: "linux",
        listRunning: () => running,
      })
      // then
      expect(result.removed).toEqual(["5.1.101"])
      expect(result.kept.toSorted()).toEqual(["5.1.154", "5.1.167"])
    } finally {
      removeTree(linkDir)
    }
  })

  test("#given Windows spelling variants (case folding, slashes, \\\\?\\ prefix, .prune deleted) #when checking identity #then every spelling matches", () => {
    // given
    const realRoot = "C:\\Users\\Alice\\.omo\\binary-runtime"
    const rootIdentity = { realRoot, normRealRoot: normalizeComparisonPath(realRoot, "win32"), folderId: undefined }
    const target = {
      entryPath: `${realRoot}\\5.1.154`,
      normEntryPath: normalizeComparisonPath(`${realRoot}\\5.1.154`, "win32"),
      normRealDir: normalizeComparisonPath(`${realRoot}\\5.1.154`, "win32"),
      folderId: undefined,
    }
    const samples = [
      "c:\\users\\alice\\.omo\\binary-runtime\\5.1.154\\omo.exe --mode rpc",
      "c:/Users/ALICE/.omo/binary-runtime/5.1.154/omo.exe --mode rpc",
      "\\\\?\\C:\\Users\\Alice\\.omo\\binary-runtime\\5.1.154\\omo.exe",
      {
        command: "unrelated",
        exe: "\\\\?\\c:\\Users\\Alice\\.omo\\binary-runtime\\.prune-5.1.154-999\\omo.exe (deleted)",
      },
    ]
    for (const sample of samples) {
      expect(isTargetInUse(createProcessSnapshot([sample], "win32"), rootIdentity, target, "5.1.154", "win32")).toBe(
        true,
      )
    }
    expect(
      isTargetInUse(
        createProcessSnapshot(["C:\\Users\\Alice\\.omo\\binary-runtime\\5.1.101\\omo.exe"], "win32"),
        rootIdentity,
        target,
        "5.1.154",
        "win32",
      ),
    ).toBe(false)
  })

  test("#given a symlinked path with spaces and direct alias to a version dir #when pruning #then identity keeps the runtime", () => {
    // given
    provision(root, "5.1.101", "5.1.154", "5.1.167", "5.1.181")
    const spacedParent = join(root, "..", `${root.split(/[\\/]/).at(-1)} with spaces`)
    const aliasDir = join(spacedParent, "custom-alias-dir")
    mkdirSync(spacedParent, { recursive: true })
    symlinkSync(join(root, "5.1.154"), aliasDir, "junction")
    try {
      // when
      const result = pruneProvisionedRuntimes({
        root,
        current: "5.1.181",
        platform: "linux",
        listRunning: () => [`${join(aliasDir, "omo")} --mode rpc`],
      })
      // then
      expect(result.removed).toEqual(["5.1.101"])
      expect(result.kept.toSorted()).toEqual(["5.1.154", "5.1.167"])
    } finally {
      removeTree(spacedParent)
    }
  })

  test("#given unresolvable symlink-loop root or candidate or unreadable listing beside dead leftover #when pruning #then fail closed and keep", () => {
    // given
    const loopRoot = join(root, "loop-root")
    symlinkSync(loopRoot, loopRoot)
    // then
    expect(pruneProvisionedRuntimes({ root: loopRoot, current: "5.1.62", platform: "linux" })).toEqual({
      removed: [],
      kept: [],
      failed: [],
    })

    const dead = `.prune-5.1.40-${0x7ffffffe}`
    provision(root, dead, "5.1.61", "5.1.62")
    const rUnreadable = pruneProvisionedRuntimes({
      root,
      current: "5.1.62",
      platform: "linux",
      listRunning: () => undefined,
    })
    expect(existsSync(join(root, dead))).toBe(true)
    expect(rUnreadable.removed).toEqual([])

    symlinkSync(join(root, "5.1.40"), join(root, "5.1.40"))
    const rLoopCand = pruneProvisionedRuntimes({ root, current: "5.1.62", platform: "linux", listRunning: () => [] })
    expect(rLoopCand.removed).toEqual([])
    expect(rLoopCand.kept.toSorted()).toEqual(["5.1.40", "5.1.61"])
    expect(() => lstatSync(join(root, "5.1.40"))).not.toThrow()
  })

  test("#given unrelated processes mentioning dead 5.1.101 or pointing at unreadable paths #when pruning #then dead 5.1.101 is still removed", () => {
    // given
    provision(root, "5.1.101", "5.1.167", "5.1.181")
    const loopPath = join(root, "unrelated-loop")
    symlinkSync(loopPath, loopPath)
    const running = [
      { pid: 1001, command: "/usr/bin/echo 5.1.101", exe: "/usr/bin/echo" },
      { pid: 1002, command: `/usr/bin/grep 5.1.101 ${loopPath}/5.1.101/file`, exe: "/usr/bin/grep" },
      { pid: 1003, command: "/usr/bin/python3 /opt/other-tool/5.1.101/run.py", exe: "/usr/bin/python3" },
    ]
    // when
    const result = pruneProvisionedRuntimes({
      root,
      current: "5.1.181",
      platform: "linux",
      listRunning: () => running,
    })
    // then
    expect(result.removed).toEqual(["5.1.101"])
    expect(result.kept).toEqual(["5.1.167"])
    expect(existsSync(join(root, "5.1.101"))).toBe(false)
  })
})
