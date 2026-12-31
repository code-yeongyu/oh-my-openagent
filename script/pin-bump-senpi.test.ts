import { afterEach, describe, expect, test } from "bun:test"
import { spawnSync } from "node:child_process"
import { createHash } from "node:crypto"
import { cpSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import {
  assertSenpiLockIntegrity,
  assertPublishedIntegrity,
  assertSingleSenpiVersion,
  installCommittedSenpi,
  isInstalledPathInsideRoot,
  updatePinManifestText,
  writeRuntimeBuildGolden,
  writeShellFixture,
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
  test("pin-bump hold and release target the repository without a checkout", () => {
    const workflow = Bun.YAML.parse(
      readFileSync(new URL("../.github/workflows/pin-bump-goldens.yml", import.meta.url), "utf8"),
    ) as {
      jobs: Record<string, { needs?: unknown; steps?: Array<{ env?: Record<string, unknown>; run?: unknown }> }>
    }
    const hold = workflow.jobs.hold
    const record = workflow.jobs.record
    const push = workflow.jobs.push
    const release = workflow.jobs.release
    const releaseRuns = (release.steps ?? []).map((step) => String(step.run ?? ""))
    for (const job of [hold, release]) {
      const mutations = job.steps?.filter((step) => String(step.run ?? "").includes("gh pr "))
      for (const step of mutations ?? []) {
        expect(step.env?.GH_REPO).toBe("${{ github.repository }}")
      }
    }
    expect(releaseRuns.some((run) => run.includes("|| true"))).toBe(false)
    expect(hold.steps?.find((step) => String(step.run ?? "").includes("--add-label"))?.env?.GH_TOKEN).toBe(
      "${{ secrets.GH_PAT }}",
    )
    expect(release.steps?.find((step) => String(step.run ?? "").includes("--remove-label"))?.env?.GH_TOKEN).toBe(
      "${{ secrets.GH_PAT }}",
    )
    expect(record.steps?.some((step) => String(step.run ?? "").includes("gh pr "))).toBe(false)
    expect(push.steps?.some((step) => String(step.run ?? "").includes("gh pr "))).toBe(false)
    expect(record.needs).toBe("hold")
    expect(push.needs).toEqual(["hold", "record"])
    expect(release.needs).toEqual(["hold", "record", "push"])
  })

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

  // The repository's own manifests: a sibling the command does not know would keep its version here (#17712).
  test("moves the engine and everything released with it in the real manifests, and nothing else", () => {
    const root = join(import.meta.dir, "..")
    const manifests = spawnSync("git", ["ls-files", "**/package.json", "package.json"], { cwd: root, encoding: "utf8" })
      .stdout.trim()
      .split("\n")
      .map((path) => readFileSync(join(root, path), "utf8"))
    const pin = JSON.parse(readFileSync(join(root, "package.json"), "utf8")).devDependencies["@code-yeongyu/senpi"]
    const pinned = manifests.filter((text) => text.includes(pin))
    expect(pinned.length).toBeGreaterThanOrEqual(5)
    for (const before of pinned) {
      const after = updatePinManifestText(before, "2099.1.1-1") ?? before
      expect(after).not.toContain(pin)
      expect(after.replaceAll("2099.1.1-1", pin)).toBe(before)
    }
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

  test("resolves symlinked root aliases before checking installed containment", () => {
    const physicalRoot = mkdtempSync(join(tmpdir(), "reg016-root-alias-"))
    scratch.push(physicalRoot)
    const installed = join(physicalRoot, "node_modules/@code-yeongyu/senpi/package.json")
    mkdirSync(join(physicalRoot, "node_modules/@code-yeongyu/senpi"), { recursive: true })
    writeFileSync(installed, "{}")
    const aliasRoot = join(tmpdir(), `reg016-root-alias-link-${Date.now()}`)
    symlinkSync(physicalRoot, aliasRoot, "dir")
    scratch.push(aliasRoot)
    expect(isInstalledPathInsideRoot(aliasRoot, join(aliasRoot, "node_modules/@code-yeongyu/senpi/package.json"))).toBe(
      true,
    )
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
  test("the bot can re-record a stale build when the PR already updated every pin", () => {
    const { root, scripts, qa, golden } = fixture()
    const version = "2026.12.19-13"
    const manifest = {
      name: "pin-replay",
      workspaces: ["engine"],
      devDependencies: { "@code-yeongyu/senpi": version },
      scripts: { "pin-bump:senpi": "node script/pin-bump-senpi.mjs", "bundle-inputs:check": "node check.mjs" },
    }
    const pinned = JSON.stringify(manifest, null, 2) + "\n"
    writeFileSync(join(root, "package.json"), pinned)
    // Only the regeneration, its check and two recording endpoints are stand-ins. Bun installs this local workspace.
    const engine = join(root, "engine")
    mkdirSync(join(engine, "dist/bundle"), { recursive: true })
    writeFileSync(join(engine, "package.json"), JSON.stringify({ name: "@code-yeongyu/senpi", version }))
    writeFileSync(join(engine, "dist/bundle/runtime-manifest.json"), '{"buildId":"installed"}\n')
    rmSync(join(root, "node_modules"), { recursive: true })
    mkdirSync(join(scripts, "sdk-parity"))
    for (const path of [
      join(scripts, "regenerate-generated.ts"),
      join(root, "check.mjs"),
      join(qa, "fused-equivalence-e2e.mjs"),
      join(scripts, "sdk-parity/scenario-run.ts"),
    ]) {
      writeFileSync(
        path,
        `import { appendFileSync } from "node:fs"; import { basename } from "node:path"; appendFileSync("steps", basename(import.meta.filename) + "\\n")`,
      )
    }
    const git = (...args: string[]) => spawnSync("git", args, { cwd: root, encoding: "utf8" })
    expect(git("add", "package.json", "engine/package.json", "packages").status).toBe(0)
    const replay = spawnSync("bun", ["run", "pin-bump:senpi", version], {
      cwd: root,
      encoding: "utf8",
      env: {
        ...process.env,
        SENPI_EQ_REPO: root,
        SENPI_EQ_LSP_DIR: root,
        SENPI_EQ_EVIDENCE_DIR: root,
        BUN_CONFIG_REGISTRY: "http://127.0.0.1:1",
      },
    })
    expect(replay.status, replay.stderr).toBe(0)
    expect(readFileSync(join(root, "steps"), "utf8").trim().split("\n")).toEqual([
      "regenerate-generated.ts",
      "fused-equivalence-e2e.mjs",
      "scenario-run.ts",
      "check.mjs",
    ])
    expect(readFileSync(join(root, "package.json"), "utf8")).toBe(pinned)
    expect(git("diff", "--name-only").stdout.trim()).toBe(
      "packages/omo-senpi/scripts/qa/fused-equivalence-golden/runtime-build.json",
    )
    expect(JSON.parse(readFileSync(join(golden, "runtime-build.json"), "utf8"))).toEqual({
      senpi: version,
      buildId: "installed",
    })
    expect(replay.stderr).toContain("3 pass")
  })
  test("fails closed when a sibling in bun.lock stayed behind or carries another hash than npm", async () => {
    const { root } = fixture()
    const entry = (key: string, name: string, version: string) =>
      `    "${key}": ["@code-yeongyu/${name}@${version}", "", { "dependencies": { "ws": "8.21.0" } }, "sha512-${name}=="],\n`
    const write = (tuiVersion: string) =>
      writeFileSync(
        join(root, "bun.lock"),
        `${entry("@code-yeongyu/senpi", "senpi", "2026.12.20-12")}${entry("@earendil-works/pi-tui", "senpi-tui", tuiVersion)}`,
      )
    write("2026.12.20-11")
    expect(() => assertSingleSenpiVersion(root, "2026.12.20-12")).toThrow("@code-yeongyu/senpi-tui@2026.12.20-11")

    write("2026.12.20-12")
    expect(() => assertSingleSenpiVersion(root, "2026.12.20-12")).not.toThrow()
    const hash = (name: string) => `sha512-${name.replace("@code-yeongyu/", "")}==`
    await assertPublishedIntegrity(root, async (name) => hash(name))
    const stale = assertPublishedIntegrity(root, async (name) => (name.endsWith("-tui") ? "sha512-new==" : hash(name)))
    expect(stale).rejects.toThrow("npm for @code-yeongyu/senpi-tui@2026.12.20-12")
  })
  test("records the bundled shell at the version the pinned Senpi depends on", () => {
    const { root } = fixture()
    const x64 = "@code-yeongyu/senpi-shell-win32-x64"
    const arm64 = "@code-yeongyu/senpi-shell-win32-arm64"
    const target = (host: string) => ({ host, files: { "bash.exe": { sha256: "old", size: 1 } } })
    const path = join(root, "script/release-binary-shell-fixture.json")
    const old = {
      version: "1.0.0",
      targets: {
        "windows-x64": target("win32-x64"),
        "windows-x64-baseline": target("win32-x64"),
        "windows-arm64": target("win32-arm64"),
      },
    }
    writeFileSync(path, JSON.stringify(old))
    const pin = (arm64Version: string) => {
      writeFileSync(
        join(root, "node_modules/@code-yeongyu/senpi/package.json"),
        JSON.stringify({ optionalDependencies: { [x64]: "1.1.0", [arm64]: arm64Version } }),
      )
      writeFileSync(
        join(root, "bun.lock"),
        `    "${x64}": ["${x64}@1.1.0", "", {}, "sha512-x64=="],
    "${arm64}": ["${arm64}@${arm64Version}", "", {}, "sha512-arm64=="],
`,
      )
    }
    const unpacked: string[] = []
    const unpack = (name: string, version: string, integrity: string, directory: string) => {
      unpacked.push(`${name}@${version} ${integrity}`)
      writeFileSync(join(directory, "bash.exe"), name)
      return directory
    }

    pin("1.1.0")
    expect(writeShellFixture(root, unpack)).toBe("1.1.0")
    const recorded = JSON.parse(readFileSync(path, "utf8"))
    const file = (name: string) => ({
      "bash.exe": { sha256: createHash("sha256").update(name).digest("hex"), size: name.length },
    })
    expect(recorded).toEqual({
      version: "1.1.0",
      targets: {
        "windows-x64": { host: "win32-x64", files: file(x64) },
        "windows-x64-baseline": { host: "win32-x64", files: file(x64) },
        "windows-arm64": { host: "win32-arm64", files: file(arm64) },
      },
    })
    expect(unpacked).toEqual([`${x64}@1.1.0 sha512-x64==`, `${arm64}@1.1.0 sha512-arm64==`])

    pin("1.2.0")
    expect(() => writeShellFixture(root, unpack)).toThrow("different versions: 1.1.0, 1.2.0")
    expect(JSON.parse(readFileSync(path, "utf8"))).toEqual(recorded)
  })
  test("fails closed when bun.lock contains multiple senpi-ai versions", () => {
    const { root } = fixture()
    writeFileSync(
      join(root, "bun.lock"),
      '"@earendil-works/pi-ai": ["@code-yeongyu/senpi-ai@2026.12.20-11"],\n"other": ["@code-yeongyu/senpi-ai@2026.12.20-12"],',
    )
    expect(() => assertSingleSenpiVersion(root, "2026.12.20-12")).toThrow(/mismatched/)
  })
})
