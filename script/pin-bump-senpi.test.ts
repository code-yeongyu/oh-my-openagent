import { afterEach, describe, expect, test } from "bun:test"
import { spawnSync } from "node:child_process"
import { cpSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import {
  assertSenpiLockIntegrity,
  installCommittedSenpi,
  updatePinManifestText,
  writeRuntimeBuildGolden,
} from "./pin-bump-senpi.mjs"

const scratch: string[] = []
afterEach(() => {
  for (const path of scratch.splice(0)) rmSync(path, { recursive: true, force: true })
})

function runFreshness(root: string) {
  return spawnSync("bun", ["test", "packages/omo-senpi/scripts/qa/fused-equivalence-golden-freshness.test.mjs"], {
    cwd: root,
    encoding: "utf8",
  })
}

function fixture() {
  const root = mkdtempSync(join(tmpdir(), "reg016-runtime-build-"))
  scratch.push(root)
  const qa = join(root, "packages/omo-senpi/scripts/qa")
  const golden = join(qa, "fused-equivalence-golden")
  mkdirSync(join(root, "node_modules/@code-yeongyu/senpi/dist/bundle"), { recursive: true })
  mkdirSync(join(golden, "linux-x64"), { recursive: true })
  mkdirSync(join(golden, "darwin-arm64"), { recursive: true })
  writeFileSync(join(root, "package.json"), '{"devDependencies":{"@code-yeongyu/senpi":"2026.12.19-13"}}\n')
  writeFileSync(
    join(root, "node_modules/@code-yeongyu/senpi/dist/bundle/runtime-manifest.json"),
    '{"buildId":"fresh-build"}\n',
  )
  writeFileSync(join(golden, "runtime-build.json"), '{\n "senpi": "2026.12.19-13",\n "buildId": "stale-build"\n}\n')
  for (const platform of ["linux-x64", "darwin-arm64"])
    writeFileSync(
      join(golden, platform, "baseline.json"),
      JSON.stringify({ runtimes: { child: "@code-yeongyu/senpi@2026.12.19-13" } }),
    )
  writeFileSync(join(golden, "linux-x64", "E21.json"), '{ "engineVersion": "2026.12.19-13" }\n')

  const scripts = join(root, "script")
  mkdirSync(scripts, { recursive: true })
  cpSync(join(import.meta.dir, "pin-bump-senpi.mjs"), join(scripts, "pin-bump-senpi.mjs"))
  cpSync(join(import.meta.dir, "update-senpi-runtime-build.mjs"), join(scripts, "update-senpi-runtime-build.mjs"))
  cpSync(
    join(import.meta.dir, "../packages/omo-senpi/scripts/qa/fused-equivalence-support.mjs"),
    join(qa, "fused-equivalence-support.mjs"),
  )
  cpSync(
    join(import.meta.dir, "../packages/omo-senpi/scripts/qa/fused-equivalence-golden-freshness.test.mjs"),
    join(qa, "fused-equivalence-golden-freshness.test.mjs"),
  )
  expect(spawnSync("git", ["init", "-q"], { cwd: root }).status).toBe(0)
  return { root, golden, scripts, qa }
}

describe("REG-016 atomic Senpi pin bump", () => {
  test("updates every CalVer Senpi manifest while preserving unrelated ranges", () => {
    const before =
      JSON.stringify(
        {
          devDependencies: { "@code-yeongyu/senpi": "2026.12.19-12", other: "^1" },
          peerDependencies: { "@code-yeongyu/senpi": "2026.12.19-12" },
        },
        null,
        2,
      ) + "\n"
    const after = updatePinManifestText(before, "2026.12.19-13")
    expect(after).toContain('"@code-yeongyu/senpi": "2026.12.19-13"')
    expect(after).toContain('"other": "^1"')
  })

  test("an existing pin is distinct from an unrelated dependency or a range", () => {
    const pinned = '{"dependencies":{"@code-yeongyu/senpi":"2026.12.19-12"}}'
    expect(updatePinManifestText(pinned, "2026.12.19-12")).toBe(pinned)
    expect(updatePinManifestText(pinned.replace("2026", "^2026"), "2026.12.19-12")).toBeUndefined()
    expect(updatePinManifestText("{}", "2026.12.19-12")).toBeUndefined()
  })

  test("real Bun boundary: force refreshes a same-version tarball after stale content", () => {
    const root = mkdtempSync(join(tmpdir(), "reg016-bun-boundary-"))
    scratch.push(root)
    const builds = ["old-build", "new-build"].map((buildId, index) => {
      const source = join(root, `senpi-${index}`)
      mkdirSync(join(source, "dist/bundle"), { recursive: true })
      writeFileSync(
        join(source, "package.json"),
        JSON.stringify({ name: "@code-yeongyu/senpi", version: "2026.12.20-11" }),
      )
      writeFileSync(join(source, "dist/bundle/runtime-manifest.json"), JSON.stringify({ buildId }))
      const packed = spawnSync("npm", ["pack", "--silent"], { cwd: source, encoding: "utf8" })
      expect(packed.status, packed.stderr).toBe(0)
      return join(source, packed.stdout.trim())
    })
    writeFileSync(
      join(root, "package.json"),
      JSON.stringify({ dependencies: { "@code-yeongyu/senpi": `file:${builds[0]}` } }),
    )
    expect(spawnSync("bun", ["install"], { cwd: root, encoding: "utf8" }).status).toBe(0)
    const installedPackage = join(root, "node_modules/@code-yeongyu/senpi")
    const installedManifest = join(installedPackage, "dist/bundle/runtime-manifest.json")
    expect(JSON.parse(readFileSync(installedManifest, "utf8")).buildId).toBe("old-build")
    writeFileSync(
      join(root, "package.json"),
      JSON.stringify({ dependencies: { "@code-yeongyu/senpi": `file:${builds[1]}` } }),
    )
    expect(spawnSync("bun", ["install", "--lockfile-only"], { cwd: root, encoding: "utf8" }).status).toBe(0)
    expect(JSON.parse(readFileSync(installedManifest, "utf8")).buildId).toBe("old-build")
    expect(() => installCommittedSenpi(root, "2026.12.20-11")).not.toThrow()
    expect(JSON.parse(readFileSync(installedManifest, "utf8")).buildId).toBe("new-build")
  })

  test("fails closed when the lockfile entry or integrity is missing", () => {
    const root = mkdtempSync(join(tmpdir(), "reg016-lock-integrity-"))
    scratch.push(root)
    writeFileSync(join(root, "bun.lock"), "{}\n")
    expect(() => assertSenpiLockIntegrity(root, "2026.12.20-11")).toThrow(
      "bun.lock has no entry for @code-yeongyu/senpi@2026.12.20-11",
    )
    writeFileSync(join(root, "bun.lock"), `"@code-yeongyu/senpi": ["@code-yeongyu/senpi@2026.12.20-11", ""]\n`)
    expect(() => assertSenpiLockIntegrity(root, "2026.12.20-11")).toThrow(
      "bun.lock has no integrity for @code-yeongyu/senpi@2026.12.20-11",
    )
  })

  test("RED -> GREEN: the workflow writer fixes a stale buildId and freshness passes before commit", () => {
    const { root, golden } = fixture()
    const red = runFreshness(root)
    expect(red.status).not.toBe(0)
    expect(`${red.stdout}${red.stderr}`).toContain("runtime-build.json")

    const repair = spawnSync("node", ["script/update-senpi-runtime-build.mjs"], { cwd: root, encoding: "utf8" })
    expect(repair.status).toBe(0)
    expect(JSON.parse(readFileSync(join(golden, "runtime-build.json"), "utf8"))).toEqual({
      senpi: "2026.12.19-13",
      buildId: "fresh-build",
    })

    const green = runFreshness(root)
    expect(green.status).toBe(0)
    expect(`${green.stdout}${green.stderr}`).toContain("3 pass")
  })
})
