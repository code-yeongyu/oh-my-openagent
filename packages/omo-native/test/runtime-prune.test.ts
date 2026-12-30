import { afterEach, beforeEach, describe, expect, test } from "bun:test"
import { spawn } from "node:child_process"
import { once } from "node:events"
import {
  copyFileSync,
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  renameSync,
  symlinkSync,
  writeFileSync,
} from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { createInterface } from "node:readline"
import { pruneProvisionedRuntimes, removeReplacedLauncher } from "../runtime-prune"
import { removeTree } from "../../../test-support/remove-tree"

let root: string

function provision(...versions: string[]): void {
  for (const version of versions) {
    mkdirSync(join(root, version), { recursive: true })
    writeFileSync(join(root, version, "omo"), version)
  }
}

const present = (version: string) => existsSync(join(root, version))
const windowsOnly = test.skipIf(process.platform !== "win32")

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

  test.each(["linux", "win32"] as const)(
    "#given a version-named link outside the runtime root #when pruning on %s #then only the link goes",
    (platform) => {
      // given: a junction on Windows (no privilege needed), a plain directory symlink elsewhere
      provision("5.1.61", "5.1.62")
      const outside = join(root, "..", `${root.split(/[\\/]/).at(-1)}-outside`)
      mkdirSync(outside, { recursive: true })
      writeFileSync(join(outside, "keep.txt"), "user data")
      writeFileSync(join(outside, "omo.exe"), "outside executable")
      symlinkSync(outside, join(root, "5.1.40"), "junction")
      try {
        // when
        const result = pruneProvisionedRuntimes({ root, current: "5.1.62", platform, listRunning: () => [] })
        // then
        expect(result.removed).toEqual(["5.1.40"])
        expect(() => lstatSync(join(root, "5.1.40"))).toThrow()
        expect(readFileSync(join(outside, "keep.txt"), "utf8")).toBe("user data")
        expect(readFileSync(join(outside, "omo.exe"), "utf8")).toBe("outside executable")
      } finally {
        removeTree(outside)
      }
    },
  )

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

  test("#given Windows #when pruning idle and incomplete runtimes #then neither needs a process listing", () => {
    // given
    provision("5.1.39", "5.1.40", "5.1.61", "5.1.62")
    writeFileSync(join(root, "5.1.40", "omo.exe"), "idle")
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
    // then
    expect(listed).toBe(0)
    expect(result.removed).toEqual(["5.1.40", "5.1.39"])
    expect(result.failed).toEqual([])
  })

  for (const [program, name] of [
    ["omo.exe", "5.1.40"],
    ["omo.exe", `.prune-5.1.40-${0x7ffffffe}`],
    ["plugin/helper.exe", "5.1.40"],
  ] as const) {
    windowsOnly(
      `#given a running ${program} in ${name} #when pruning #then the whole runtime stays until exit`,
      async () => {
        // given
        provision("5.1.61", "5.1.62")
        const directory = join(root, name)
        const executable = join(directory, program)
        mkdirSync(join(directory, "plugin"), { recursive: true })
        if (program !== "omo.exe") writeFileSync(join(directory, "omo.exe"), "idle")
        writeFileSync(join(directory, ".provisioned"), "complete")
        writeFileSync(join(directory, "plugin", "index.js"), "payload")
        copyFileSync(process.execPath, executable)
        const child = spawn(
          executable,
          ["-e", 'process.stdin.on("data", () => console.log("alive")); console.log("ready")'],
          {
            windowsHide: true,
            timeout: 15_000,
          },
        )
        const closed = once(child, "close")
        const lines = createInterface({ input: child.stdout })[Symbol.asyncIterator]()
        try {
          expect((await lines.next()).value).toBe("ready")
          // when
          const result = pruneProvisionedRuntimes({ root, current: "5.1.62" })
          // then
          expect(present(name)).toBe(true)
          expect(readFileSync(join(directory, ".provisioned"), "utf8")).toBe("complete")
          expect(readFileSync(join(directory, "plugin", "index.js"), "utf8")).toBe("payload")
          expect(lstatSync(executable).size).toBe(lstatSync(process.execPath).size)
          expect(result).toEqual({ removed: [], kept: name === "5.1.40" ? ["5.1.61", name] : ["5.1.61"], failed: [] })
          child.stdin.write("ping\n")
          expect((await lines.next()).value).toBe("alive")
        } finally {
          child.kill()
          await closed
        }
        expect(pruneProvisionedRuntimes({ root, current: "5.1.62" }).failed).toEqual([])
        expect(present(name)).toBe(false)
      },
    )
  }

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
})

describe("removeReplacedLauncher", () => {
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
