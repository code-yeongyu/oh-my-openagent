import { afterEach, describe, expect, test } from "bun:test"
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { dirname, join } from "node:path"
import { removeTreeSync } from "../../../test-support/remove-tree"
import { fixedProgramPath, installFixedProgram, sweepReplacedPrograms } from "../fixed-program"
import { reexecProvisionedRuntime } from "../provisioned-handoff"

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

const replaced = (home: string) => readdirSync(join(home, "runtime")).filter((name) => name.startsWith("omo.old-"))

describe("installFixedProgram", () => {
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
    expect(replaced(home)).toEqual([])
  })

  test("#given a file that is not the stamped one #when the release starts #then its own program is put back", () => {
    const home = omoHome()
    const path = install(home, "5.1.200") ?? ""
    rmSync(path)
    writeFileSync(path, "something else")
    install(home, "5.1.200")
    expect(readFileSync(path, "utf8")).toBe("program 5.1.200")
  })

  test("#given a session of the old release #when an update replaces its program #then its file keeps a name until its runtime is gone", () => {
    const home = omoHome()
    const { ino } = statSync(install(home, "5.1.200") ?? "")
    install(home, "5.1.201")
    const [old] = replaced(home)
    expect(statSync(join(home, "runtime", old ?? "")).ino).toBe(ino)

    sweepReplacedPrograms(home)
    expect(replaced(home)).toEqual([old ?? ""])
    rmSync(join(home, "binary-runtime", "5.1.200"), { recursive: true })
    sweepReplacedPrograms(home)
    expect(replaced(home)).toEqual([])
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
