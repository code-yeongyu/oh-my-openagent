import { chmodSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"

import { afterEach, beforeEach, expect, test } from "vitest"

import {
  type ComputerEngineHost,
  computerEngineFiles,
  computerEnginePayloadDir,
  locateComputerEngine,
  refuseSystem,
} from "../src/index.ts"
import { executableHeader } from "./executable-header.ts"

let root = ""
beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "omo-computer-engine-"))
})
afterEach(() => rmSync(root, { recursive: true, force: true }))

function installed(name: string, host: ComputerEngineHost): string {
  const packageDir = join(root, name)
  const dir = join(packageDir, computerEnginePayloadDir(host))
  mkdirSync(dir, { recursive: true })
  for (const file of computerEngineFiles(host)) {
    writeFileSync(join(dir, file), executableHeader(host), { mode: 0o755 })
  }
  return packageDir
}

// Darwin 23 is the kernel of macOS 14.
const MAC = { platform: "darwin", arch: "arm64", release: "23.0.0" }
const dirOf = (packageDir: string) => join(packageDir, computerEnginePayloadDir("darwin-arm64"))

test.each([
  ["darwin", "arm64", "darwin-arm64"],
  ["darwin", "x64", "darwin-x64"],
  ["linux", "x64", "linux-x64"],
  ["linux", "arm64", "linux-arm64"],
] as const)("the complete package of %s %s gives its engine", (platform, arch, host) => {
  const packageDir = installed("package", host)

  expect(locateComputerEngine({ platform, arch, release: "23.0.0", packageDirs: [packageDir] })).toEqual({
    path: join(packageDir, computerEnginePayloadDir(host), "omo-computer-engine"),
  })
})

test("a Mac needs the engine and both helpers in one directory", () => {
  expect(computerEngineFiles("darwin-arm64")).toEqual([
    "omo-computer-engine",
    "omo-computer-capture-helper",
    "omo-computer-presence-helper",
  ])
  expect(computerEngineFiles("darwin-x64")).toEqual(computerEngineFiles("darwin-arm64"))
})

test.each(["omo-computer-capture-helper", "omo-computer-presence-helper"])(
  "a missing %s is refused by name",
  (file) => {
    const packageDir = installed("package", "darwin-arm64")
    rmSync(join(dirOf(packageDir), file))

    expect(locateComputerEngine({ ...MAC, packageDirs: [packageDir] })).toEqual({
      refusal: { code: "missing", file, dir: dirOf(packageDir), message: expect.stringContaining(file) },
    })
  },
)

test.each(computerEngineFiles("darwin-arm64"))("%s of the other architecture is refused by name", (file) => {
  const packageDir = installed("package", "darwin-arm64")
  writeFileSync(join(dirOf(packageDir), file), executableHeader("darwin-x64"))

  expect(locateComputerEngine({ ...MAC, packageDirs: [packageDir] })).toEqual({
    refusal: {
      code: "wrong-architecture",
      file,
      dir: dirOf(packageDir),
      builtFor: "darwin-x64",
      message: expect.stringContaining(file),
    },
  })
})

test.each([
  ["an empty file", Buffer.alloc(0)],
  ["a script", Buffer.from("#!/bin/sh\nexit 0\n# longer than any header\n")],
])("%s in place of a helper is refused by name", (_what, bytes) => {
  const packageDir = installed("package", "darwin-arm64")
  writeFileSync(join(dirOf(packageDir), "omo-computer-capture-helper"), bytes)

  expect(locateComputerEngine({ ...MAC, packageDirs: [packageDir] })).toMatchObject({
    refusal: { code: "wrong-architecture", file: "omo-computer-capture-helper", builtFor: undefined },
  })
})

// Windows has no execute permission to take away, and no release of the engine for it reads one.
test.skipIf(process.platform === "win32")("a helper that may not be executed is refused by name", () => {
  const packageDir = installed("package", "darwin-arm64")
  chmodSync(join(dirOf(packageDir), "omo-computer-presence-helper"), 0o644)

  expect(locateComputerEngine({ ...MAC, packageDirs: [packageDir] })).toMatchObject({
    refusal: { code: "not-executable", file: "omo-computer-presence-helper" },
  })
})

test("the first package that holds an engine decides, also when it is broken", () => {
  const empty = join(root, "empty")
  const broken = installed("broken", "darwin-arm64")
  const complete = installed("complete", "darwin-arm64")
  rmSync(join(dirOf(broken), "omo-computer-presence-helper"))

  expect(locateComputerEngine({ ...MAC, packageDirs: [empty, complete, broken] })).toEqual({
    path: join(dirOf(complete), "omo-computer-engine"),
  })
  expect(locateComputerEngine({ ...MAC, packageDirs: [empty, broken, complete] })).toMatchObject({
    refusal: { code: "missing", file: "omo-computer-presence-helper", dir: dirOf(broken) },
  })
})

test("without any engine the refusal names it and where it belongs", () => {
  const empty = join(root, "empty")

  expect(locateComputerEngine({ ...MAC, packageDirs: [empty] })).toMatchObject({
    refusal: { code: "missing", file: "omo-computer-engine", dir: dirOf(empty) },
  })
})

test("a macOS its helpers cannot load on is refused with the version that is needed, however complete the package", () => {
  const packageDirs = [installed("package", "darwin-arm64")]

  expect(locateComputerEngine({ ...MAC, release: "22.6.0", packageDirs })).toEqual({
    refusal: { code: "macos-too-old", neededMacos: 14, message: expect.stringContaining("macOS 14") },
  })
  expect(refuseSystem({ platform: "darwin", release: "22.6.0" })).toMatchObject({ code: "macos-too-old" })
  // The kernel's number says nothing about another system.
  expect(refuseSystem({ platform: "linux", release: "6.8.0" })).toBeUndefined()
})

test("a system without an engine build is refused as such", () => {
  expect(locateComputerEngine({ platform: "win32", arch: "x64", packageDirs: [root] })).toEqual({
    refusal: { code: "unsupported-host", host: "win32-x64", message: expect.stringContaining("win32-x64") },
  })
})
