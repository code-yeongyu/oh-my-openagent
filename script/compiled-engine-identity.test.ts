import { afterAll, beforeAll, describe, expect, test } from "bun:test"
import { compareEngineOrdinal, engineBuildIdentityFrom, type EngineBuildIdentity } from "@code-yeongyu/senpi"
import { mkdtempSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import type { OmoBuildInfo } from "../packages/omo-native/build-info"
import { compileDefinesForOmoBinary, createStampedPackageJson } from "./build-omo-binary"
import { readSenpiPackageJson } from "./engine-build-defines"
import { senpiPackageDir } from "./engine-sidecar-sources"
import { removeTreeSync } from "../test-support/remove-tree"

const entry = join(import.meta.dir, "fixtures", "compiled-engine-identity", "entry.ts")
const pinned = readSenpiPackageJson(senpiPackageDir) as { readonly version: string }
const [year, month, day, post = 0] = pinned.version.split(/[.-]/).map(Number)
const nextVersion = `${year}.${month}.${day}-${post + 1}`
const omobVersion = "0.0.0-omob.2a41028.6cbd012"
const omobBuildInfo: OmoBuildInfo = {
  command: "omob",
  omo: { commit: "2a41028aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa", committedAt: "2026-11-30T01:00:00Z", branch: "dev" },
  engine: { commit: "6cbd012bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb", committedAt: "2026-11-30T01:00:00Z", branch: "main" },
}

let root = ""

beforeAll(() => {
  root = mkdtempSync(join(tmpdir(), "omo-engine-identity-"))
})

// Windows briefly holds the just-run omo.exe image after the probe exits, so a bare rmSync fails with EBUSY (#16351).
afterAll(() => {
  removeTreeSync(root, { maxRetries: 10, retryDelay: 200 })
})

function compiledOmobIdentity(): EngineBuildIdentity {
  const binary = join(root, process.platform === "win32" ? "omo.exe" : "omo")
  writeFileSync(join(root, "package.json"), createStampedPackageJson(omobVersion, omobBuildInfo))
  const args = compileDefinesForOmoBinary({ buildInfo: omobBuildInfo, senpiPackage: pinned })
  const built = Bun.spawnSync(
    [process.execPath, "build", "--compile", "--external", "canvas", ...args, entry, "--outfile", binary],
    { stdout: "pipe", stderr: "pipe" },
  )
  if (built.exitCode !== 0) throw new Error(`bun build --compile failed:\n${built.stderr.toString()}`)
  const ran = Bun.spawnSync([binary], { cwd: root, stdout: "pipe", stderr: "pipe" })
  if (ran.exitCode !== 0) throw new Error(`the compiled probe failed:\n${ran.stderr.toString()}`)
  return JSON.parse(ran.stdout.toString().trim().split("\n").at(-1) ?? "") as EngineBuildIdentity
}

describe("compiled engine identity", () => {
  test("#given the pinned senpi package #when the compile defines are resolved #then they carry its CalVer", () => {
    expect(compileDefinesForOmoBinary({ senpiPackage: pinned })).toContain(
      `SENPI_ENGINE_VERSION=${JSON.stringify(pinned.version)}`,
    )
  })

  test("#given an engine package without a senpi CalVer #when compile defines are resolved #then the build refuses", () => {
    expect(() => compileDefinesForOmoBinary({ senpiPackage: { version: "5.1.78" } })).toThrow("no senpi CalVer version")
    expect(() => compileDefinesForOmoBinary({})).toThrow("no senpi CalVer version")
  })

  // #14314, #15771: a compiled omob build beside its omo package.json reports the embedded senpi CalVer plus its build
  // epoch, so senpi orders it against release builds (the same define without an epoch) instead of refusing the pair.
  test("#given a compiled omob build #when senpi orders it against releases #then it is ordered by engine CalVer", () => {
    const omob = compiledOmobIdentity()
    expect(omob.text).toBe(`${pinned.version}+1796000400.6cbd012`)
    expect(omob.ordinal).toEqual([year, month, day, post, 1796000400])
    expect(compareEngineOrdinal(engineBuildIdentityFrom({ version: nextVersion }), omob)).toBe(1)
    expect(compareEngineOrdinal(engineBuildIdentityFrom({ version: pinned.version }), omob)).toBe(0)
  })
})
