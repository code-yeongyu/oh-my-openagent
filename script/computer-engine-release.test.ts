/// <reference types="bun-types" />

import { afterEach, beforeEach, describe, expect, test } from "bun:test"
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"

import { type ComputerEngineHost, computerEngineFiles } from "../packages/omo-computer-engine/src/index"
import { executableHeader } from "../packages/omo-computer-engine/test/executable-header"
import {
  buildComputerEngine,
  computerEngineTarget,
  stageCompiledComputerEngine,
  stageComputerEngine,
} from "./computer-engine-release"
import { RELEASE_BINARY_TARGETS, resolveExpectedSidecarRelPaths, stageSidecarPayload } from "./build-omo-binary"
import { desktopEngineTarget, engineTrustHelperTarget } from "./release-desktop-engine-target"
import { KEYCHAIN_HELPER_SOURCE } from "./release-keychain-helper-target"

const posixTest = test.skipIf(process.platform === "win32")

let root = ""
beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "omo-computer-release-"))
})
afterEach(() => rmSync(root, { recursive: true, force: true }))

/** Writes the files of one build, without the mode bits, as a downloaded artifact has them. */
function built(dir: string, host: ComputerEngineHost): string {
  mkdirSync(dir, { recursive: true })
  for (const file of computerEngineFiles(host)) writeFileSync(join(dir, file), executableHeader(host), { mode: 0o644 })
  return dir
}

const FILES = ["omo-computer-engine", "omo-computer-capture-helper", "omo-computer-presence-helper"] as const

describe("the computer engine in the compiled payload", () => {
  test("every darwin binary promises the engine and both helpers, and no other target does", () => {
    const hosts: Readonly<Record<string, string>> = {
      "darwin-arm64": "darwin-arm64",
      "darwin-x64": "darwin-x64",
      "darwin-x64-baseline": "darwin-x64",
    }
    for (const target of RELEASE_BINARY_TARGETS) {
      const promised = resolveExpectedSidecarRelPaths(target).filter(
        (path) => path.startsWith("native/prebuilds/") && path.includes("/omo-computer-"),
      )
      const host = hosts[target.target]
      const expected = host === undefined ? [] : FILES.map((file) => `native/prebuilds/${host}/${file}`)
      expect(promised.sort(), target.target).toEqual(expected.sort())
    }
  })

  posixTest("the three files are staged beside each other and executable", () => {
    built(join(root, "target/x86_64-apple-darwin/release"), "darwin-x64")

    const staged = stageCompiledComputerEngine("darwin-x64-baseline", join(root, "stage"), root)

    expect(staged).toEqual(FILES.map((file) => `native/prebuilds/darwin-x64/${file}`))
    for (const path of staged) expect(statSync(join(root, "stage", path)).mode & 0o777).toBe(0o755)
    expect(stageCompiledComputerEngine("linux-x64", join(root, "stage"), root)).toEqual([])
  })

  posixTest("a payload without the presence helper fails before the plugin build, by name", () => {
    const name = "darwin-arm64"
    const target = RELEASE_BINARY_TARGETS.find((entry) => entry.target === name)
    const sources = [desktopEngineTarget(name).source, engineTrustHelperTarget(name).source, KEYCHAIN_HELPER_SOURCE]
    if (target === undefined) throw new Error(`${name} target expected`)
    for (const source of sources) {
      if (source === null) throw new Error("available target expected")
      mkdirSync(join(root, source, ".."), { recursive: true })
      writeFileSync(join(root, source), "present")
    }
    rmSync(join(built(join(root, "target/aarch64-apple-darwin/release"), name), "omo-computer-presence-helper"))

    expect(() => stageSidecarPayload(target, join(root, "stage"), "1.0.0", undefined, root)).toThrow(
      /omo-computer-presence-helper is missing/,
    )
    expect(existsSync(join(root, "stage", "plugin"))).toBe(false)
  })
})

describe("staging one build", () => {
  posixTest.each(FILES)("%s of the other architecture is refused by name", (file) => {
    const from = built(join(root, "from"), "darwin-arm64")
    writeFileSync(join(from, file), executableHeader("darwin-x64"))

    expect(() => stageComputerEngine("darwin-arm64", from, join(root, "to"))).toThrow(
      new RegExp(`${file} .*darwin-x64.*darwin-arm64`),
    )
  })

  test("the assets of a release travel in a directory of their host", () => {
    expect(computerEngineTarget("darwin-x64-baseline")).toEqual({
      host: "darwin-x64",
      assetDir: "computer-engine-darwin-x64",
      sourceDir: join("target", "x86_64-apple-darwin", "release"),
    })
    expect(computerEngineTarget("windows-x64")).toBeNull()
  })
})

describe("building", () => {
  posixTest("one build makes the engine and both helpers for the same architecture, beside each other", () => {
    const bin = join(root, "bin")
    const log = join(root, "calls")
    mkdirSync(bin)
    writeFileSync(join(root, "header"), executableHeader("darwin-x64"))
    const release = join(root, "target/x86_64-apple-darwin/release")
    const stub = (name: string, body: string) => {
      writeFileSync(join(bin, name), `#!/bin/sh\necho "${name} $*" >> "${log}"\n${body}\n`)
      chmodSync(join(bin, name), 0o755)
    }
    const put = (to: string) => `cp "${root}/header" ${to}; chmod 755 ${to}`
    stub(
      "cargo",
      `d="$CARGO_TARGET_DIR/x86_64-apple-darwin/release"; mkdir -p "$d"; ${put('"$d/omo-computer-engine"')}`,
    )
    stub("xcrun", `for out; do :; done; ${put('"$out"')}`)

    const env = { ...process.env, PATH: `${bin}:${process.env.PATH ?? ""}`, CARGO_TARGET_DIR: join(root, "elsewhere") }
    buildComputerEngine("darwin-x64", root, env)

    expect(stageComputerEngine("darwin-x64", release, join(root, "out"))).toEqual(FILES)
    const calls = readFileSync(log, "utf8").trim().split("\n")
    expect(calls[0]).toBe("cargo build --release -p omo-computer-engine --locked --target x86_64-apple-darwin")
    expect(calls.slice(1).map((call) => call.startsWith("xcrun clang -arch x86_64 "))).toEqual([true, true])
  })

  posixTest("a failed compiler fails the build and names the command", () => {
    const bin = join(root, "bin")
    mkdirSync(bin)
    writeFileSync(join(bin, "cargo"), "#!/bin/sh\nexit 101\n", { mode: 0o755 })

    expect(() => buildComputerEngine("darwin-arm64", root, { ...process.env, PATH: `${bin}:/usr/bin:/bin` })).toThrow(
      /cargo build .*omo-computer-engine.* 101/,
    )
  })
})
