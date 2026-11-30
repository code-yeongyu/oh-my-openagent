/// <reference types="bun-types" />

import { afterEach, beforeEach, describe, expect, it } from "bun:test"
import { mkdtempSync } from "node:fs"
import { lstat, mkdir, readFile, rm, symlink, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { linkRootRuntimeBin } from "./codex-cache-bins"
import { windowsCommandShim } from "./codex-cache-command-shim"
import { posixRuntimeWrapper, RUNTIME_WRAPPER_MARKER, windowsRuntimeWrapper } from "./codex-cache-runtime-wrapper"
import { removeManagedCodexBins } from "./codex-cleanup-bins"
import { hasNativeExecutableMagic, isGeneratedRuntimeWrapperFile } from "./codex-generated-bin-guard"

// A native omo build bundles the installer, so both marker strings, and even a full wrapper header, can sit in
// its payload. The bytes after the magic mimic that.
function nativeBinary(magic: readonly number[]): Buffer {
  return Buffer.concat([
    Buffer.from(magic),
    Buffer.from(`\n# ${RUNTIME_WRAPPER_MARKER}\n`),
    Buffer.alloc(8192),
    Buffer.from(`#!/bin/sh\n# ${RUNTIME_WRAPPER_MARKER}\n@echo off\r\nrem ${RUNTIME_WRAPPER_MARKER}\r\n`),
  ])
}

const ELF = [0x7f, 0x45, 0x4c, 0x46]
const MACH_O_64_LE = [0xcf, 0xfa, 0xed, 0xfe]
const PE = [0x4d, 0x5a]

let root = ""
let savedHome: string | undefined

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "omo-codex-generated-bin-guard-"))
  savedHome = process.env["HOME"]
  process.env["HOME"] = join(root, "home")
})

afterEach(async () => {
  if (savedHome === undefined) delete process.env["HOME"]
  else process.env["HOME"] = savedHome
  await rm(root, { recursive: true, force: true })
})

async function repoFixture(): Promise<{ repoRoot: string; binDir: string; codexHome: string }> {
  const repoRoot = join(root, "repo")
  await mkdir(join(repoRoot, "dist", "cli"), { recursive: true })
  await writeFile(join(repoRoot, "dist", "cli", "index.js"), "")
  const binDir = join(root, "bin")
  await mkdir(binDir, { recursive: true })
  return { repoRoot, binDir, codexHome: join(root, "codex") }
}

describe("hasNativeExecutableMagic", () => {
  it("#given ELF, Mach-O, universal Mach-O and PE prefixes #when checked #then each is a native executable", () => {
    const magics = [
      ELF,
      [0xfe, 0xed, 0xfa, 0xce],
      [0xfe, 0xed, 0xfa, 0xcf],
      [0xce, 0xfa, 0xed, 0xfe],
      MACH_O_64_LE,
      [0xca, 0xfe, 0xba, 0xbe],
      [0xbe, 0xba, 0xfe, 0xca],
      PE,
    ]
    for (const magic of magics) expect(hasNativeExecutableMagic(Buffer.from(magic))).toBe(true)
  })

  it("#given a generated wrapper #when checked #then it is not a native executable", () => {
    expect(hasNativeExecutableMagic(Buffer.from("#!/bin/sh\n"))).toBe(false)
    expect(hasNativeExecutableMagic(Buffer.from("@echo off\r\n"))).toBe(false)
  })
})

describe("isGeneratedRuntimeWrapperFile", () => {
  it("#given an ELF binary embedding the marker #when checked #then it is not a generated wrapper", async () => {
    // given
    const path = join(root, "omo")
    await writeFile(path, nativeBinary(ELF))

    // when
    const generated = await isGeneratedRuntimeWrapperFile(path)

    // then
    expect(generated).toBe(false)
  })

  it("#given the marker on line 2 under a foreign first line #when checked #then it is not a generated wrapper", async () => {
    // given
    const path = join(root, "omo")
    await writeFile(path, `#!/usr/bin/env bash\n# ${RUNTIME_WRAPPER_MARKER}\n`)

    // when
    const generated = await isGeneratedRuntimeWrapperFile(path)

    // then
    expect(generated).toBe(false)
  })
})

describe("linkRootRuntimeBin keeps native omo binaries", () => {
  for (const [label, magic] of [["ELF", ELF], ["Mach-O", MACH_O_64_LE]] as const) {
    it(`#given bin/omo is a ${label} binary with the marker mid-payload #when installing #then it stays byte-identical`, async () => {
      // given
      const fixture = await repoFixture()
      const omo = join(fixture.binDir, "omo")
      const bytes = nativeBinary(magic)
      await writeFile(omo, bytes)

      // when
      await linkRootRuntimeBin({ ...fixture, platform: "linux" })

      // then
      expect(await readFile(omo)).toEqual(bytes)
    })
  }

  it("#given bin/omo is an ELF binary and no cached CLI exists #when installing #then it stays byte-identical", async () => {
    // given
    const fixture = await repoFixture()
    await rm(join(fixture.repoRoot, "dist"), { recursive: true })
    const omo = join(fixture.binDir, "omo")
    const bytes = nativeBinary(ELF)
    await writeFile(omo, bytes)

    // when
    const link = await linkRootRuntimeBin({ ...fixture, platform: "linux" })

    // then
    expect(link).toBeNull()
    expect(await readFile(omo)).toEqual(bytes)
  })

  it("#given bin/omo.cmd is a PE binary embedding the marker #when installing on win32 #then it stays byte-identical", async () => {
    // given
    const fixture = await repoFixture()
    const omo = join(fixture.binDir, "omo.cmd")
    const bytes = nativeBinary(PE)
    await writeFile(omo, bytes)

    // when
    await linkRootRuntimeBin({ ...fixture, platform: "win32" })

    // then
    expect(await readFile(omo)).toEqual(bytes)
  })

  it("#given ~/.omo/install.json records bin/omo as the native launcher #when installing #then that path is never removed", async () => {
    // given: even a file that reads like a generated wrapper is kept once the native installer claims its path
    const fixture = await repoFixture()
    const omo = join(fixture.binDir, "omo")
    const content = `#!/bin/sh\n# ${RUNTIME_WRAPPER_MARKER}\n`
    await writeFile(omo, content)
    await mkdir(join(root, "home", ".omo"), { recursive: true })
    await writeFile(join(root, "home", ".omo", "install.json"), JSON.stringify({ method: "standalone", binPath: omo }))

    // when
    await linkRootRuntimeBin({ ...fixture, platform: "linux" })

    // then
    expect(await readFile(omo, "utf8")).toBe(content)
  })

  it("#given a genuine POSIX legacy wrapper #when installing #then it is still removed", async () => {
    // given
    const fixture = await repoFixture()
    const omo = join(fixture.binDir, "omo")
    await writeFile(omo, posixRuntimeWrapper("omo", "/x/cli.js", fixture.codexHome, fixture.binDir, "/x/node.js"))

    // when
    await linkRootRuntimeBin({ ...fixture, platform: "linux" })

    // then
    await expect(lstat(omo)).rejects.toThrow()
  })

  it("#given a genuine Windows CRLF legacy wrapper #when installing on win32 #then it is still removed", async () => {
    // given
    const fixture = await repoFixture()
    const omo = join(fixture.binDir, "omo.cmd")
    await writeFile(omo, windowsRuntimeWrapper("omo", "C:\\x\\cli.js", fixture.codexHome, fixture.binDir, "C:\\x\\node.js"))

    // when
    await linkRootRuntimeBin({ ...fixture, platform: "win32" })

    // then
    await expect(lstat(omo)).rejects.toThrow()
  })
})

describe("removeManagedCodexBins keeps native omo binaries", () => {
  it("#given bin/omo is a symlink to an ELF binary embedding the marker #when uninstalling #then the link and target survive", async () => {
    // given
    const fixture = await repoFixture()
    const target = join(root, "native", "omo")
    await mkdir(join(root, "native"), { recursive: true })
    const bytes = nativeBinary(ELF)
    await writeFile(target, bytes)
    const omo = join(fixture.binDir, "omo")
    await symlink(target, omo)

    // when
    const removed = await removeManagedCodexBins(fixture.binDir, "linux")

    // then
    expect(removed).toEqual([])
    expect((await lstat(omo)).isSymbolicLink()).toBe(true)
    expect(await readFile(target)).toEqual(bytes)
  })

  it("#given bin/omo.cmd is a PE binary embedding both markers #when uninstalling on win32 #then it stays byte-identical", async () => {
    // given
    const fixture = await repoFixture()
    const omo = join(fixture.binDir, "omo.cmd")
    const bytes = Buffer.concat([nativeBinary(PE), Buffer.from(`\n${windowsCommandShim("C:\\x\\cli.js")}`)])
    await writeFile(omo, bytes)

    // when
    const removed = await removeManagedCodexBins(fixture.binDir, "win32")

    // then
    expect(removed).toEqual([])
    expect(await readFile(omo)).toEqual(bytes)
  })

  it("#given genuine POSIX and Windows legacy wrappers #when uninstalling #then both are removed", async () => {
    // given
    const fixture = await repoFixture()
    const posix = join(fixture.binDir, "omo")
    const windows = join(fixture.binDir, "omo.cmd")
    await writeFile(posix, posixRuntimeWrapper("omo", "/x/cli.js", fixture.codexHome, fixture.binDir, "/x/node.js"))
    await writeFile(windows, windowsRuntimeWrapper("omo", "C:\\x\\cli.js", fixture.codexHome, fixture.binDir, "C:\\x\\node.js"))

    // when
    const removedPosix = await removeManagedCodexBins(fixture.binDir, "linux")
    const removedWindows = await removeManagedCodexBins(fixture.binDir, "win32")

    // then
    expect(removedPosix).toEqual([posix])
    expect(removedWindows).toEqual([windows])
  })
})
