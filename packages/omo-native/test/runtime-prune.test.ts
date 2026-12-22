import { afterEach, beforeEach, describe, expect, test } from "bun:test"
import {
  chmodSync,
  copyFileSync,
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  renameSync,
  symlinkSync,
  writeFileSync,
} from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { pruneProvisionedRuntimes, removeReplacedLauncher } from "../runtime-prune"
import { createProcessSnapshot, isTargetInUse, normalizeComparisonPath } from "../runtime-prune-identity"
import { removeTree } from "../../../test-support/remove-tree"

async function spawnRuntimeProcess(options: { readonly execPath: string; readonly scriptPath: string }): Promise<{
  readonly proc: ReturnType<typeof Bun.spawn>
  readonly releaseAndCollect: () => Promise<{
    readonly exitCode: number
    readonly stdout: string
    readonly stderr: string
  }>
}> {
  const proc = Bun.spawn(
    [options.execPath, "-c", 'printf "READY\\n"; read line; exec "$1" "$2"', "_", process.execPath, options.scriptPath],
    {
      stdin: "pipe",
      stdout: "pipe",
      stderr: "pipe",
    },
  )
  const reader = (proc.stdout as ReadableStream<Uint8Array>).getReader()
  const decoder = new TextDecoder()
  let buffered = ""
  const deadline = Date.now() + 10_000
  while (!buffered.includes("READY\n")) {
    const remaining = deadline - Date.now()
    if (remaining <= 0) {
      proc.kill()
      throw new Error(`second process did not become ready within 10s (stdout=${JSON.stringify(buffered)})`)
    }
    const chunk = await Promise.race([
      reader.read(),
      new Promise<{ done: true; value: undefined }>((resolve) =>
        setTimeout(() => resolve({ done: true, value: undefined }), remaining),
      ),
    ])
    if (chunk.done || !chunk.value) {
      proc.kill()
      throw new Error(`second process exited before READY (stdout=${JSON.stringify(buffered)})`)
    }
    buffered += decoder.decode(chunk.value, { stream: true })
  }
  return {
    proc,
    releaseAndCollect: async () => {
      const stdin = proc.stdin as import("bun").FileSink
      stdin.write("GO\n")
      await stdin.end()
      let rest = buffered
      while (true) {
        const next = await reader.read()
        if (next.done) break
        rest += decoder.decode(next.value, { stream: true })
      }
      rest += decoder.decode()
      const stderr = await new Response(proc.stderr as ReadableStream<Uint8Array>).text()
      const exitCode = await proc.exited
      return { exitCode, stdout: rest, stderr }
    },
  }
}

let root: string

function provision(...versions: string[]): void {
  for (const version of versions) {
    mkdirSync(join(root, version), { recursive: true })
    writeFileSync(join(root, version, "omo"), version)
  }
}

const present = (version: string) => existsSync(join(root, version))

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "omo-runtime-prune-"))
})

afterEach(() => removeTree(root))

describe("pruneProvisionedRuntimes", () => {
  test("#given older, newer and in-use runtimes #when a fresh runtime prunes #then only idle runtimes older than the rollback one are removed", () => {
    // given
    provision("5.1.40", "5.1.56", "5.1.60", "5.1.61", "5.1.62", "5.2.0", "handoff-fixture")
    const running = [`${join(root, "5.1.40", "omo")} --mode rpc`, "/usr/bin/zsh"]
    // when
    const result = pruneProvisionedRuntimes({ root, current: "5.1.62", platform: "linux", listRunning: () => running })
    // then
    expect(result.removed.toSorted()).toEqual(["5.1.56", "5.1.60"])
    expect(result.kept.toSorted()).toEqual(["5.1.40", "5.1.61"])
    expect(result.failed).toEqual([])
    for (const kept of ["5.1.40", "5.1.61", "5.1.62", "5.2.0", "handoff-fixture"]) expect(present(kept)).toBe(true)
    for (const removed of ["5.1.56", "5.1.60"]) expect(present(removed)).toBe(false)
  })

  test("#given a version-named link to a directory outside the runtime root #when a fresh runtime prunes #then the link goes and its target is untouched", () => {
    // given: a junction on Windows (no privilege needed), a plain directory symlink elsewhere
    provision("5.1.61", "5.1.62")
    const outside = join(root, "..", `${root.split(/[\\/]/).at(-1)}-outside`)
    mkdirSync(outside, { recursive: true })
    writeFileSync(join(outside, "keep.txt"), "user data")
    symlinkSync(outside, join(root, "5.1.40"), "junction")
    try {
      // when
      const result = pruneProvisionedRuntimes({ root, current: "5.1.62", platform: "linux", listRunning: () => [] })
      // then
      expect(result.removed).toEqual(["5.1.40"])
      expect(() => lstatSync(join(root, "5.1.40"))).toThrow()
      expect(readFileSync(join(outside, "keep.txt"), "utf8")).toBe("user data")
    } finally {
      removeTree(outside)
    }
  })

  test("#given an old runtime that starts between the listing and its rename #when a fresh runtime prunes #then the second listing puts it back", () => {
    // given: idle at the first listing, running from its original path by the second
    provision("5.1.40", "5.1.56", "5.1.61", "5.1.62")
    const listings = [[] as string[], [`${join(root, "5.1.40", "omo")} --mode rpc`]]
    let calls = 0
    // when
    const result = pruneProvisionedRuntimes({
      root,
      current: "5.1.62",
      platform: "linux",
      listRunning: () => listings[calls++],
    })
    // then
    expect(calls).toBe(2)
    expect(result.removed).toEqual(["5.1.56"])
    expect(result.kept.toSorted()).toEqual(["5.1.40", "5.1.61"])
    expect(readFileSync(join(root, "5.1.40", "omo"), "utf8")).toBe("5.1.40")
    expect(readdirSync(root).filter((name) => name.startsWith(".prune-"))).toEqual([])
  })

  test("#given the second listing cannot be read #when a fresh runtime prunes #then every renamed runtime goes back", () => {
    // given
    provision("5.1.40", "5.1.56", "5.1.61", "5.1.62")
    const listings = [[] as string[], undefined]
    let calls = 0
    // when
    const result = pruneProvisionedRuntimes({
      root,
      current: "5.1.62",
      platform: "linux",
      listRunning: () => listings[calls++],
    })
    // then
    expect(result.removed).toEqual([])
    for (const version of ["5.1.40", "5.1.56"]) expect(readFileSync(join(root, version, "omo"), "utf8")).toBe(version)
  })

  test("#given the running processes cannot be listed #when a fresh runtime prunes #then nothing is removed", () => {
    // given
    provision("5.1.40", "5.1.60", "5.1.61", "5.1.62")
    // when
    const result = pruneProvisionedRuntimes({
      root,
      current: "5.1.62",
      platform: "linux",
      listRunning: () => undefined,
    })
    // then
    expect(result.removed).toEqual([])
    expect(result.kept.toSorted()).toEqual(["5.1.40", "5.1.60", "5.1.61"])
    for (const version of ["5.1.40", "5.1.60", "5.1.61"]) expect(present(version)).toBe(true)
  })

  test("#given only the rollback runtime is older #when a fresh runtime prunes #then it never lists processes", () => {
    // given
    provision("5.1.61", "5.1.62")
    let listed = 0
    // when
    const result = pruneProvisionedRuntimes({
      root,
      current: "5.1.62",
      platform: "linux",
      listRunning: () => {
        listed += 1
        return []
      },
    })
    // then
    expect(result).toEqual({ removed: [], kept: ["5.1.61"], failed: [] })
    expect(listed).toBe(0)
  })

  test("#given beta runtimes #when the stable release prunes #then prerelease versions order below their release", () => {
    // given
    provision("5.0.0-0.beta.89", "5.0.0-0.beta.90", "5.0.0")
    // when
    const result = pruneProvisionedRuntimes({ root, current: "5.0.0", platform: "linux", listRunning: () => [] })
    // then
    expect(result.removed).toEqual(["5.0.0-0.beta.89"])
    expect(result.kept).toEqual(["5.0.0-0.beta.90"])
  })

  test("#given Windows #when a fresh runtime prunes #then it lists no processes and leaves an open runtime to the rename lock", () => {
    // given
    provision("5.1.40", "5.1.61", "5.1.62")
    let listed = 0
    // when
    const result = pruneProvisionedRuntimes({
      root,
      current: "5.1.62",
      platform: "win32",
      listRunning: () => {
        listed += 1
        return undefined
      },
    })
    // then: nothing here holds 5.1.40 open, so the rename succeeds and it goes
    expect(listed).toBe(0)
    expect(result.removed).toEqual(["5.1.40"])
  })

  test("#given renamed trees from a dead and a live pruner #when a fresh runtime prunes #then only the dead pruner's leftover is removed", () => {
    // given: a pid no process holds, and the parent of this test run, which is alive and may still rename its tree back
    const dead = `.prune-5.1.40-${0x7ffffffe}`
    const live = `.prune-5.1.39-${process.ppid}`
    provision(dead, live, "5.1.62")
    // when
    const result = pruneProvisionedRuntimes({ root, current: "5.1.62", platform: "linux", listRunning: () => [] })
    // then
    expect(present(dead)).toBe(false)
    expect(present(live)).toBe(true)
    expect(present("5.1.62")).toBe(true)
    expect(result.failed).toEqual([])
  })

  test("#given a concurrent pruner that renames a runtime before this one does #when a fresh runtime prunes #then it counts as removed, not failed", () => {
    // given: the other pruner takes 5.1.40 between this pruner's listing and its rename
    provision("5.1.40", "5.1.56", "5.1.61", "5.1.62")
    let calls = 0
    const listRunning = () => {
      if (calls++ === 0) renameSync(join(root, "5.1.40"), join(root, `.prune-5.1.40-${process.ppid}`))
      return []
    }
    // when
    const result = pruneProvisionedRuntimes({ root, current: "5.1.62", platform: "linux", listRunning })
    // then
    expect(result.failed).toEqual([])
    expect(result.removed.toSorted()).toEqual(["5.1.40", "5.1.56"])
    expect(result.kept).toEqual(["5.1.61"])
  })

  // #15264 review M1: a session host unit that serves another agent dir is not refreshed, so its runtime must survive.
  test("#given the installed session host unit names an idle runtime two releases back #when a fresh runtime prunes #then that runtime is kept on its own account", () => {
    provision("5.1.60", "5.1.61", "5.1.62")
    const result = pruneProvisionedRuntimes({ root, current: "5.1.63", listRunning: () => [], keep: ["5.1.60"] })
    expect(present("5.1.60")).toBe(true)
    expect(present("5.1.62")).toBe(true)
    expect(present("5.1.61")).toBe(false)
    expect(result.kept.toSorted()).toEqual(["5.1.60", "5.1.62"])
    expect(result.removed).toEqual(["5.1.61"])
  })

  test("#given no runtime root #when a fresh runtime prunes #then it reports nothing", () => {
    expect(pruneProvisionedRuntimes({ root: join(root, "missing"), current: "5.1.62", platform: "linux" })).toEqual({
      removed: [],
      kept: [],
      failed: [],
    })
  })

  if (process.platform !== "win32") {
    test("#given a real second process running from the real runtime path #when a fresh runtime prunes through a symlinked ~/.omo #then the runtime survives and loads a module after prune (#17672)", async () => {
      // given: completely isolated scratch homes, never linked to real ~/.omo
      const realHome = join(root, "real-home")
      const scratchHome = join(root, "scratch-home")
      const realRoot = join(realHome, ".omo", "binary-runtime")
      for (const version of ["5.1.101", "5.1.154", "5.1.167", "5.1.181"]) {
        mkdirSync(join(realRoot, version), { recursive: true })
      }
      mkdirSync(scratchHome, { recursive: true })
      symlinkSync(join(realHome, ".omo"), join(scratchHome, ".omo"))
      const linkRoot = join(scratchHome, ".omo", "binary-runtime")

      const exePath = join(realRoot, "5.1.154", "omo")
      copyFileSync("/bin/sh", exePath)
      chmodSync(exePath, 0o755)
      writeFileSync(join(realRoot, "5.1.154", "lazy-dep.mjs"), 'export const tag = "loaded-after-prune-17672"\n')
      const loadScript = join(realRoot, "5.1.154", "load-after-prune.mjs")
      writeFileSync(loadScript, 'const mod = await import("./lazy-dep.mjs"); console.log("LOADED:" + mod.tag);\n')

      const second = await spawnRuntimeProcess({ execPath: exePath, scriptPath: loadScript })
      try {
        // when: prune through the symlinked root using the real OS process table
        const result = pruneProvisionedRuntimes({ root: linkRoot, current: "5.1.181" })
        // then: 5.1.154 survives, idle 5.1.101 is removed, and the second process loads lazy-dep.mjs after prune
        expect(result.removed).toEqual(["5.1.101"])
        expect(result.kept.toSorted()).toEqual(["5.1.154", "5.1.167"])
        expect(existsSync(join(realRoot, "5.1.154", "lazy-dep.mjs"))).toBe(true)
        const outcome = await second.releaseAndCollect()
        expect(outcome.exitCode).toBe(0)
        expect(outcome.stdout).toContain("LOADED:loaded-after-prune-17672")
      } finally {
        second.proc.kill()
        await second.proc.exited.catch(() => {})
      }
    })

    test("#given a real second process launched through a symlinked ~/.omo #when a fresh runtime prunes through the real root #then the runtime survives and loads a module after prune (#17672)", async () => {
      // given: reverse direction - process started through symlink, prune runs with real root
      const realHome = join(root, "real-home-rev")
      const scratchHome = join(root, "scratch-home-rev")
      const realRoot = join(realHome, ".omo", "binary-runtime")
      for (const version of ["5.1.101", "5.1.154", "5.1.167", "5.1.181"]) {
        mkdirSync(join(realRoot, version), { recursive: true })
      }
      mkdirSync(scratchHome, { recursive: true })
      symlinkSync(join(realHome, ".omo"), join(scratchHome, ".omo"))
      const linkRoot = join(scratchHome, ".omo", "binary-runtime")

      const realExe = join(realRoot, "5.1.154", "omo")
      copyFileSync("/bin/sh", realExe)
      chmodSync(realExe, 0o755)
      writeFileSync(join(realRoot, "5.1.154", "lazy-dep.mjs"), 'export const tag = "loaded-after-reverse-prune"\n')
      const loadScript = join(realRoot, "5.1.154", "load-after-prune.mjs")
      writeFileSync(loadScript, 'const mod = await import("./lazy-dep.mjs"); console.log("LOADED:" + mod.tag);\n')

      const linkExe = join(linkRoot, "5.1.154", "omo")
      const second = await spawnRuntimeProcess({ execPath: linkExe, scriptPath: loadScript })
      try {
        // when: prune through the real root using the real OS process table
        const result = pruneProvisionedRuntimes({ root: realRoot, current: "5.1.181" })
        // then
        expect(result.removed).toEqual(["5.1.101"])
        expect(result.kept.toSorted()).toEqual(["5.1.154", "5.1.167"])
        expect(existsSync(join(realRoot, "5.1.154", "lazy-dep.mjs"))).toBe(true)
        const outcome = await second.releaseAndCollect()
        expect(outcome.exitCode).toBe(0)
        expect(outcome.stdout).toContain("LOADED:loaded-after-reverse-prune")
      } finally {
        second.proc.kill()
        await second.proc.exited.catch(() => {})
      }
    })

    test("#given a dead pruner left a .prune tree that a real second process still runs from #when a fresh runtime prunes #then the in-use .prune tree is kept (#17672)", async () => {
      // given: process runs from 5.1.154, then a dead pruner leaves it renamed to .prune-5.1.154-<deadPid>
      const realHome = join(root, "real-home-leftover")
      const realRoot = join(realHome, ".omo", "binary-runtime")
      for (const version of ["5.1.154", "5.1.181"]) {
        mkdirSync(join(realRoot, version), { recursive: true })
      }
      const exePath = join(realRoot, "5.1.154", "omo")
      copyFileSync("/bin/sh", exePath)
      chmodSync(exePath, 0o755)
      const leftoverName = `.prune-5.1.154-${0x7ffffffe}`
      const loadScript = join(realRoot, leftoverName, "load-after-prune.mjs")
      writeFileSync(join(realRoot, "5.1.154", "lazy-dep.mjs"), 'export const tag = "leftover-survived"\n')
      writeFileSync(
        join(realRoot, "5.1.154", "load-after-prune.mjs"),
        'const mod = await import("./lazy-dep.mjs"); console.log("LOADED:" + mod.tag);\n',
      )

      const second = await spawnRuntimeProcess({ execPath: exePath, scriptPath: loadScript })
      try {
        renameSync(join(realRoot, "5.1.154"), join(realRoot, leftoverName))
        // when: a subsequent launch runs prune
        pruneProvisionedRuntimes({ root: realRoot, current: "5.1.181" })
        // then: the dead pruner's .prune tree is NOT deleted while a live process runs from it
        expect(existsSync(join(realRoot, leftoverName, "lazy-dep.mjs"))).toBe(true)
        const outcome = await second.releaseAndCollect()
        expect(outcome.exitCode).toBe(0)
        expect(outcome.stdout).toContain("LOADED:leftover-survived")
      } finally {
        second.proc.kill()
        await second.proc.exited.catch(() => {})
      }
    })
  }

  test("#given a process whose exe reads .prune-<version>-<pid>/omo (deleted) #when a fresh runtime prunes #then that version is kept (#17672)", () => {
    // given
    provision("5.1.101", "5.1.154", "5.1.167", "5.1.181")
    const linkDir = join(root, "..", `${root.split(/[\\/]/).at(-1)}-link-deleted`)
    symlinkSync(root, linkDir, "junction")
    try {
      const running = [
        {
          pid: 4242,
          command: "/unrelated/argv0",
          exe: `${join(root, ".prune-5.1.154-99999", "omo")} (deleted)`,
        },
      ]
      // when: prune through a symlinked root
      const result = pruneProvisionedRuntimes({
        root: linkDir,
        current: "5.1.181",
        platform: "linux",
        listRunning: () => running,
      })
      // then
      expect(result.removed).toEqual(["5.1.101"])
      expect(result.kept.toSorted()).toEqual(["5.1.154", "5.1.167"])
      expect(present("5.1.154")).toBe(true)
      expect(present("5.1.101")).toBe(false)
    } finally {
      removeTree(linkDir)
    }
  })

  if (process.platform !== "win32") {
    test("#given a macOS spelling mismatch (/private/tmp vs /tmp and case folding) #when a fresh runtime prunes #then the in-use runtime is kept (#17672)", () => {
      // given
      const macTmpRoot = mkdtempSync(join("/tmp", "omo-prune-darwin-"))
      try {
        for (const version of ["5.1.101", "5.1.154", "5.1.167", "5.1.181"]) {
          mkdirSync(join(macTmpRoot, version), { recursive: true })
          writeFileSync(join(macTmpRoot, version, "omo"), version)
        }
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
        expect(existsSync(join(macTmpRoot, "5.1.154"))).toBe(true)
      } finally {
        removeTree(macTmpRoot)
      }
    })
  }

  test("#given Windows spelling variants (case folding, slashes, \\\\?\\ prefix, and .prune deleted) #when checking runtime identity #then every spelling matches the runtime (#17672)", () => {
    // given
    const realRoot = "C:\\Users\\Alice\\.omo\\binary-runtime"
    const rootIdentity = {
      realRoot,
      normRealRoot: normalizeComparisonPath(realRoot, "win32"),
      folderId: undefined,
    }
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
    // when / then
    for (const sample of samples) {
      const snap = createProcessSnapshot([sample], "win32")
      expect(isTargetInUse(snap, rootIdentity, target, "5.1.154", "win32")).toBe(true)
    }
    const unrelatedSnap = createProcessSnapshot(["C:\\Users\\Alice\\.omo\\binary-runtime\\5.1.101\\omo.exe"], "win32")
    expect(isTargetInUse(unrelatedSnap, rootIdentity, target, "5.1.154", "win32")).toBe(false)
  })

  test("#given a symlinked path containing spaces and a direct alias to a version folder #when a fresh runtime prunes #then device/inode and realpath identity keep the runtime (#17672)", () => {
    // given
    provision("5.1.101", "5.1.154", "5.1.167", "5.1.181")
    const spacedParent = join(root, "..", `${root.split(/[\\/]/).at(-1)} with spaces`)
    const aliasDir = join(spacedParent, "custom-alias-dir")
    mkdirSync(spacedParent, { recursive: true })
    symlinkSync(join(root, "5.1.154"), aliasDir, "junction")
    try {
      const running = [`${join(aliasDir, "omo")} --mode rpc`]
      // when
      const result = pruneProvisionedRuntimes({
        root,
        current: "5.1.181",
        platform: "linux",
        listRunning: () => running,
      })
      // then
      expect(result.removed).toEqual(["5.1.101"])
      expect(result.kept.toSorted()).toEqual(["5.1.154", "5.1.167"])
      expect(present("5.1.154")).toBe(true)
    } finally {
      removeTree(spacedParent)
    }
  })

  test("#given an unresolvable symlink-loop root #when a fresh runtime prunes #then nothing is removed (#17672)", () => {
    // given
    const loopRoot = join(root, "loop-root")
    symlinkSync(loopRoot, loopRoot)
    // when
    const result = pruneProvisionedRuntimes({ root: loopRoot, current: "5.1.62", platform: "linux" })
    // then
    expect(result).toEqual({ removed: [], kept: [], failed: [] })
  })

  test("#given an unreadable process listing beside a dead pruner leftover #when a fresh runtime prunes #then the leftover is kept fail-closed (#17672)", () => {
    // given
    const dead = `.prune-5.1.40-${0x7ffffffe}`
    provision(dead, "5.1.62")
    // when
    const result = pruneProvisionedRuntimes({
      root,
      current: "5.1.62",
      platform: "linux",
      listRunning: () => undefined,
    })
    // then
    expect(present(dead)).toBe(true)
    expect(result.removed).toEqual([])
  })

  test("#given a candidate version whose target is a symlink loop (unresolvable realpath) #when a fresh runtime prunes #then that version is kept fail-closed (#17672)", () => {
    // given
    provision("5.1.61", "5.1.62")
    symlinkSync(join(root, "5.1.40"), join(root, "5.1.40"))
    // when
    const result = pruneProvisionedRuntimes({
      root,
      current: "5.1.62",
      platform: "linux",
      listRunning: () => [],
    })
    // then: cannot resolve 5.1.40 -> fail closed and keep it
    expect(result.removed).toEqual([])
    expect(result.kept.toSorted()).toEqual(["5.1.40", "5.1.61"])
    expect(() => lstatSync(join(root, "5.1.40"))).not.toThrow()
  })
})

describe("removeReplacedLauncher", () => {
  test("#given Windows case differences between launcher spelling and .old files on disk #when removing replaced launchers #then case-folded matches are removed (#17672)", () => {
    // given
    writeFileSync(join(root, "omo.exe.old"), "old")
    writeFileSync(join(root, "omo.exe.old-12345678-1234-1234-1234-123456789abc"), "rollback")
    // when: launcher path uses different casing than the directory entries
    removeReplacedLauncher(join(root, "OMO.EXE"), "win32")
    // then
    expect(existsSync(join(root, "omo.exe.old"))).toBe(false)
    expect(existsSync(join(root, "omo.exe.old-12345678-1234-1234-1234-123456789abc"))).toBe(false)
  })
  test("#given unique rollback executables from completed Windows updates #then the next launch removes them while preserving unrelated files", () => {
    const launcher = join(root, "omo.exe")
    const rollback = `${launcher}.old-12345678-1234-1234-1234-123456789abc`
    const unrelated = `${launcher}.old-user-backup`
    writeFileSync(rollback, "released old image")
    writeFileSync(unrelated, "user file")
    removeReplacedLauncher(launcher, "win32")
    expect(existsSync(rollback)).toBe(false)
    expect(existsSync(unrelated)).toBe(true)
  })

  test("#given the launcher a Windows replace command moved aside #when the new version first runs #then the .old file is removed", () => {
    // given
    const launcher = join(root, "omo.exe")
    writeFileSync(`${launcher}.old`, "old")
    // when
    removeReplacedLauncher(launcher, "win32")
    // then
    expect(existsSync(`${launcher}.old`)).toBe(false)
  })

  test("#given a POSIX launcher #when the new version first runs #then a file named .old is left alone", () => {
    // given
    const launcher = join(root, "omo")
    writeFileSync(`${launcher}.old`, "user file")
    // when
    removeReplacedLauncher(launcher, "linux")
    // then
    expect(existsSync(`${launcher}.old`)).toBe(true)
  })
})
