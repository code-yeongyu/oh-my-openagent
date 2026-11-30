import { afterAll, beforeAll, describe, expect, test } from "bun:test"
import { compareEngineOrdinal, type EngineBuildIdentity } from "@code-yeongyu/senpi"
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import type { OmoBuildInfo } from "../packages/omo-native/build-info"
import { compileDefinesForOmoBinary, createStampedPackageJson } from "./build-omo-binary"
import { readSenpiPackageJson } from "./engine-build-defines"
import { senpiPackageDir } from "./engine-sidecar-sources"

const entry = join(import.meta.dir, "fixtures", "compiled-engine-identity", "entry.ts")
const pinned = readSenpiPackageJson(senpiPackageDir) as { readonly version: string }
const [year, month, day, post = 0] = pinned.version.split(/[.-]/).map(Number)
const nextVersion = `${year}.${month}.${day}-${post + 1}`

function omobBuildInfo(committedAt: string): OmoBuildInfo {
  return {
    command: "omob",
    omo: { commit: "2a41028aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa", committedAt, branch: "dev" },
    engine: { commit: "6cbd012bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb", committedAt, branch: "main" },
  }
}

let root = ""

beforeAll(() => {
  root = mkdtempSync(join(tmpdir(), "omo-engine-identity-"))
})

afterAll(() => {
  rmSync(root, { recursive: true, force: true })
})

function probe(omoVersion: string, senpiVersion: string, buildInfo?: OmoBuildInfo): EngineBuildIdentity {
  const cwd = join(root, omoVersion)
  mkdirSync(cwd)
  const binary = join(cwd, process.platform === "win32" ? "omo.exe" : "omo")
  writeFileSync(join(cwd, "package.json"), createStampedPackageJson(omoVersion, buildInfo))
  const args = compileDefinesForOmoBinary({ buildInfo, senpiPackage: { ...pinned, version: senpiVersion } })
  const built = Bun.spawnSync(
    [process.execPath, "build", "--compile", "--external", "canvas", ...args, entry, "--outfile", binary],
    { stdout: "pipe", stderr: "pipe" },
  )
  if (built.exitCode !== 0) throw new Error(`bun build --compile failed:\n${built.stderr.toString()}`)
  const ran = Bun.spawnSync([binary], { cwd, stdout: "pipe", stderr: "pipe" })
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

  test("#given two compiled omo builds #when they report their engine identity #then their ordinals follow senpi CalVer order", () => {
    // Vary the embedded version at compile time while keeping the installed engine source fixed.
    const older = probe("5.1.79", pinned.version)
    const newer = probe("5.1.81", nextVersion)
    expect(older.text).toBe(pinned.version)
    expect(newer.text).toBe(nextVersion)
    expect(older.ordinal).toEqual([year, month, day, post, 0])
    expect(newer.ordinal).toEqual([year, month, day, post + 1, 0])
  }, 300_000)

  // #15771: a host from an omob source build must be orderable against release binaries and other omob builds, so a
  // handoff in either direction is decided by senpi's comparator instead of refused as uncomparable.
  test("#given omob and release builds #when senpi orders their identities #then source builds order by CalVer and build epoch", () => {
    const omob = probe("0.0.0-omob.2a41028.6cbd012", pinned.version, omobBuildInfo("2026-11-30T01:00:00Z"))
    const laterOmob = probe("0.0.0-omob.2a41029.6cbd013", pinned.version, omobBuildInfo("2026-11-30T02:00:00Z"))
    const release = probe("5.1.90", pinned.version)
    const nextRelease = probe("5.1.91", nextVersion)
    expect(omob.text).toBe(`${pinned.version}+1796000400.6cbd012`)
    expect(omob.ordinal).toEqual([year, month, day, post, 1796000400])
    expect(compareEngineOrdinal(nextRelease, omob)).toBe(1)
    expect(compareEngineOrdinal(release, omob)).toBe(0)
    expect(compareEngineOrdinal(laterOmob, omob)).toBe(1)
  }, 600_000)
})
