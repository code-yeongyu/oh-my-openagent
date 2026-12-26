import { afterEach, describe, expect, test } from "bun:test"
import {
  closeSync,
  existsSync,
  fstatSync,
  mkdirSync,
  mkdtempSync,
  openSync,
  readdirSync,
  readFileSync,
  renameSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs"
import { tmpdir } from "node:os"
import { dirname, join } from "node:path"
import { removeTreeSync } from "../../../test-support/remove-tree"
import { fixedProgramPath, installFixedProgram, overtakenProgram, serviceProgram } from "../fixed-program"
import { reexecProvisionedRuntime, replaceWithServiceProgram } from "../provisioned-handoff"

const homes: string[] = []
afterEach(() => {
  for (const home of homes.splice(0)) removeTreeSync(home)
})

function omoHome(): string {
  const home = mkdtempSync(join(tmpdir(), "omo-fixed-program-"))
  homes.push(home)
  return home
}

function provision(home: string, version: string): string {
  const runtime = join(home, "binary-runtime", version, "omo")
  mkdirSync(dirname(runtime), { recursive: true })
  writeFileSync(runtime, `program ${version}`, { mode: 0o755 })
  return runtime
}

const install = (home: string, version: string, platform: NodeJS.Platform = "darwin") =>
  installFixedProgram({ runtime: provision(home, version), version, omoHome: home, platform })

// Permission bits and the number of a file's names: what macOS looks at, and Windows does not have.
describe.skipIf(process.platform === "win32")("installFixedProgram", () => {
  test("#given two releases #when each starts #then both run from the same path with their own bytes", () => {
    const home = omoHome()
    const first = install(home, "5.1.200")
    expect(first).toBe(fixedProgramPath(home))
    expect(readFileSync(first ?? "", "utf8")).toBe("program 5.1.200")

    expect(install(home, "5.1.201")).toBe(first)
    expect(readFileSync(first ?? "", "utf8")).toBe("program 5.1.201")
    expect(statSync(first ?? "").mode & 0o111).toBe(0o111)
  })

  test("#given an installed program #when the same release starts again #then the file is left alone", () => {
    const home = omoHome()
    const path = install(home, "5.1.200") ?? ""
    const { ino } = statSync(path)
    install(home, "5.1.200")
    expect(statSync(path).ino).toBe(ino)
  })

  test("#given a file that is not the stamped one #when the release starts #then its own program is put back", () => {
    const home = omoHome()
    const path = install(home, "5.1.200") ?? ""
    rmSync(path)
    writeFileSync(path, "something else")
    install(home, "5.1.200")
    expect(readFileSync(path, "utf8")).toBe("program 5.1.200")
  })

  test("#given another release that takes the path right after this one's rename #when this release starts again #then its own program is put back", () => {
    const home = omoHome()
    const path = fixedProgramPath(home)
    const rename: typeof renameSync = (from, to) => {
      renameSync(from, to)
      install(home, "5.1.201")
    }
    installFixedProgram({
      runtime: provision(home, "5.1.200"),
      version: "5.1.200",
      omoHome: home,
      platform: "darwin",
      rename,
    })
    expect(readFileSync(path, "utf8")).toBe("program 5.1.201")

    install(home, "5.1.200")
    expect(readFileSync(path, "utf8")).toBe("program 5.1.200")
  })

  // macOS follows a running program to every other name its file gets, and asks again under it (#17902).
  test("#given a session of the old release #when an update replaces its program #then the old file keeps no other name", () => {
    const home = omoHome()
    const before = openSync(install(home, "5.1.200") ?? "", "r")
    try {
      install(home, "5.1.201")
      expect(fstatSync(before).nlink).toBe(0)
      expect(readdirSync(join(home, "runtime")).sort()).toEqual(["omo", "omo.json"])
    } finally {
      closeSync(before)
    }
  })

  test.each(["linux", "win32"] as const)("#given %s #when a release starts #then nothing changes", (platform) => {
    const home = omoHome()
    expect(install(home, "5.1.200", platform)).toBeUndefined()
    expect(existsSync(join(home, "runtime"))).toBe(false)
  })

  test("#given a path that cannot be written #when a release starts #then the versioned copy is used as before", () => {
    const home = omoHome()
    writeFileSync(join(home, "runtime"), "a file where the folder belongs")
    expect(install(home, "5.1.200")).toBeUndefined()
  })
})

test("#given a start whose program another version replaced #when that version runs #then the copy the start was meant for goes on", () => {
  const home = omoHome()
  const mine = provision(home, "5.1.200")
  const winner = provision(home, "5.1.201")
  const running = install(home, "5.1.201") ?? ""
  const from = (over: Partial<Parameters<typeof overtakenProgram>[0]> = {}) =>
    overtakenProgram({ running, expected: winner, omoHome: home, meant: mine, platform: "darwin", ...over })
  expect(from()).toBe(mine)
  expect(from({ meant: winner })).toBeUndefined()
  expect(from({ meant: undefined })).toBeUndefined()
  expect(from({ meant: join(home, "binary-runtime", "5.1.199", "omo") })).toBeUndefined()
  expect(from({ running: join(home, "bin", "omo") })).toBeUndefined()
  expect(from({ platform: "linux" })).toBeUndefined()
})

describe("serviceProgram", () => {
  const started = (home: string, version: string, over: Partial<Parameters<typeof serviceProgram>[0]> = {}) =>
    serviceProgram({ version, omoHome: home, env: {}, platform: "darwin", parentPid: 1, ...over })

  test("#given a service of the installed release #when launchd starts it #then it goes on from the fixed path", () => {
    const home = omoHome()
    const fixed = install(home, "5.1.200")
    expect(started(home, "5.1.200")).toBe(fixed)

    const calls: unknown[] = []
    replaceWithServiceProgram(fixed ?? "", "/runtime/5.1.200/omo", {
      argv: ["daemon", "run"],
      env: { KEPT: "1" },
      execve: (file, argv, env) => void calls.push({ file, argv, env }),
    })
    expect(calls).toEqual([
      {
        file: fixed,
        argv: ["/runtime/5.1.200/omo", "daemon", "run"],
        env: { KEPT: "1", OMO_PROVISIONED_HANDOFF: "/runtime/5.1.200/omo" },
      },
    ])
  })

  test("#given a service of another release #when launchd starts it #then it stays on its own copy and the file is left alone", () => {
    const home = omoHome()
    const fixed = install(home, "5.1.201") ?? ""
    expect(started(home, "5.1.200")).toBeUndefined()
    expect(readFileSync(fixed, "utf8")).toBe("program 5.1.201")
  })

  test("#given a start that is not launchd's, is not on macOS or was handed descriptors #then it goes on as it is", () => {
    const home = omoHome()
    install(home, "5.1.200")
    expect(started(home, "5.1.200", { parentPid: 4711 })).toBeUndefined()
    expect(started(home, "5.1.200", { platform: "linux" })).toBeUndefined()
    expect(started(home, "5.1.200", { env: { SENPI_RPC_HOST_STARTUP_EVENTS: "1" } })).toBeUndefined()
    expect(started(home, "5.1.200", { env: { SENPI_PRIVATE_FDS: "[]" } })).toBeUndefined()
  })
})

test("#given a fixed program #when the launch hands off #then that file runs under the name of its version", async () => {
  const calls: [string, string[]][] = []
  await reexecProvisionedRuntime("/home/binary-runtime/5.1.200/omo", {
    program: "/home/runtime/omo",
    argv: ["--mode", "rpc"],
    env: {},
    platform: "darwin",
    execve: (file, argv) => void calls.push([file, argv]),
  })
  expect(calls).toEqual([["/home/runtime/omo", ["/home/binary-runtime/5.1.200/omo", "--mode", "rpc"]]])
})
