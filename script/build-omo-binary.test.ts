// script/build-omo-binary.test.ts
// Contract tests for the per-target compiled omo release binaries.

import { describe, expect, test } from "bun:test"
import { spawnSync } from "node:child_process"
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from "node:fs"
import { createHash } from "node:crypto"
import { tmpdir } from "node:os"
import { dirname, join, resolve } from "node:path"
import { fileURLToPath } from "node:url"
import { removeTreeSync } from "../test-support/remove-tree"
import {
  assertBinarySizeBudget,
  assertEngineGraphBundled,
  BINARY_HEADROOM_WARN_BYTES,
  EMBEDDED_PAYLOAD_ROOT,
  ENGINE_MINIMUM_MODULES,
  MAX_BINARY_BYTES,
  parseBundledModuleCount,
  PLUGIN_PAYLOAD_DIRECTORIES,
  PLUGIN_PAYLOAD_FILES,
  RELEASE_BINARY_TARGETS,
  buildRuntimeManifest,
  runtimeManifestFileContent,
  collectStagedFiles,
  createStampedPackageJson,
  embeddedNameForRelPath,
  relPathForEmbeddedName,
  reportBinaryHeadroom,
  reportEmbeddedPayload,
  resolveExpectedSidecarRelPaths,
  RUNTIME_MANIFEST_REL_PATH,
  stageSidecarPayload,
} from "./build-omo-binary"
import { PAYLOAD_DIRECTORIES, PAYLOAD_FILES } from "./build-omo-native"
import {
  desktopEngineTarget,
  engineTrustHelperTarget,
  gitJobHelperTarget,
  memoryFileHelperTarget,
  stageCompiledDesktopEngine,
  stageCompiledEngineTrustHelper,
  stageCompiledGitJobHelper,
  stageCompiledMemoryFileHelper,
} from "./release-desktop-engine-target"
import { KEYCHAIN_HELPER_SOURCE, keychainHelperPayload } from "./release-keychain-helper-target"
import * as binaryBuilder from "./build-omo-binary"

const scriptDir = dirname(fileURLToPath(import.meta.url))
const repoRoot = resolve(scriptDir, "..")

function makeTempDir(prefix: string): string {
  return mkdtempSync(join(tmpdir(), prefix))
}

function stageParityFixture(stageDir: string, relPaths: readonly string[]): void {
  for (const relPath of relPaths) {
    const filePath = join(stageDir, ...relPath.split("/"))
    mkdirSync(dirname(filePath), { recursive: true })
    const contents = relPath.endsWith("runtime-manifest.json") ? "{}\n" : `fixture:${relPath}\n`
    writeFileSync(filePath, contents, "utf8")
  }
}

const PREBUILD_HOSTS: Readonly<Record<string, string | null>> = {
  "darwin-arm64": "darwin-arm64",
  "darwin-x64": "darwin-x64",
  "darwin-x64-baseline": "darwin-x64",
  "linux-x64": "linux-x64",
  "linux-x64-baseline": "linux-x64",
  "linux-arm64": "linux-arm64",
  "linux-x64-musl": null,
  "linux-x64-musl-baseline": null,
  "linux-arm64-musl": null,
  "windows-x64": "win32-x64",
  "windows-x64-baseline": "win32-x64",
  "windows-arm64": "win32-arm64",
}

function nativeFixture(published = false) {
  const targets = (available: (target: string) => boolean) =>
    Object.fromEntries(
      Object.entries(PREBUILD_HOSTS).map(([target, prebuildHost]) => [
        target,
        { available: prebuildHost !== null && available(target), prebuildHost },
      ]),
    )
  return {
    $comment: "Native prebuild test fixture",
    generatedAt: "2026-09-14",
    prebuilds: {
      senpi_pty: {
        packageName: "@code-yeongyu/senpi-pty",
        targets: targets((target) => published || target === "darwin-arm64"),
      },
      senpi_grep: { packageName: "@code-yeongyu/senpi", targets: targets(() => published) },
    },
  }
}

function runStagingCommand(command: string, args: readonly string[], cwd: string): void {
  const result = spawnSync(command, [...args], { cwd, encoding: "utf8" })
  if (result.error !== undefined) throw result.error
  if (result.status !== 0) throw new Error(`${command} failed: ${result.stdout}\n${result.stderr}`)
}

// Replace only the registry boundary: the fallback still finds and extracts a real tarball.
function packedPrebuildDependencies(packageDir: string, archiveRoot: string, packageSpec: string) {
  const commands: string[] = []
  return {
    commands,
    resolvePackageDir: () => packageDir,
    runCommand(command: string, args: readonly string[], cwd: string): void {
      commands.push(command)
      if (command === "npm") {
        expect(args).toEqual(["pack", packageSpec])
        runStagingCommand("tar", ["czf", join(cwd, "fixture.tgz"), "-C", archiveRoot, "package"], cwd)
      } else {
        runStagingCommand(command, args, cwd)
      }
    },
  }
}

const unexpectedPack = (): never => {
  throw new Error("local prebuild must not invoke npm pack")
}

describe("RELEASE_BINARY_TARGETS", () => {
  test("#given the release target map #when inspected #then it lists the twelve published targets", () => {
    // given
    const expected = [
      "darwin-arm64",
      "darwin-x64",
      "darwin-x64-baseline",
      "linux-x64",
      "linux-x64-baseline",
      "linux-arm64",
      "linux-x64-musl",
      "linux-x64-musl-baseline",
      "linux-arm64-musl",
      "windows-x64",
      "windows-x64-baseline",
      "windows-arm64",
    ]

    // when
    const targets = RELEASE_BINARY_TARGETS.map((entry) => entry.target)

    // then
    expect(RELEASE_BINARY_TARGETS).toHaveLength(12)
    expect(targets.slice().sort()).toEqual(expected.slice().sort())
  })

  test("#given the windows-arm64 target #when inspected #then it compiles for TRUE arm64, not x64 emulation", () => {
    // given
    const windowsArm64 = RELEASE_BINARY_TARGETS.find((entry) => entry.target === "windows-arm64")

    // when
    const bunTarget = windowsArm64?.bunTarget

    // then
    expect(bunTarget).toBe("bun-windows-arm64")
  })

  test("#given every non-windows-arm64 target #when inspected #then the bun target is bun-<target>", () => {
    // given
    const others = RELEASE_BINARY_TARGETS.filter((entry) => entry.target !== "windows-arm64")

    // when
    const mismatched = others.filter((entry) => entry.bunTarget !== `bun-${entry.target}`)

    // then
    expect(mismatched).toEqual([])
  })

  test("#given windows targets #when inspected #then the output binary carries the .exe suffix", () => {
    // given
    const windowsTargets = RELEASE_BINARY_TARGETS.filter((entry) => entry.os === "windows")
    const posixTargets = RELEASE_BINARY_TARGETS.filter((entry) => entry.os !== "windows")

    // when
    const windowsNames = windowsTargets.map((entry) => entry.binaryName)
    const posixNames = posixTargets.map((entry) => entry.binaryName)

    // then
    expect(windowsNames).toEqual(windowsTargets.map((entry) => `omo-${entry.target}.exe`))
    expect(posixNames).toEqual(posixTargets.map((entry) => `omo-${entry.target}`))
  })

  test("#given the native fixture on disk #when loaded #then every package covers all targets at the engine pin", () => {
    const fixture = JSON.parse(
      readFileSync(join(scriptDir, "release-binary-native-fixture.json"), "utf8"),
    ) as ReturnType<typeof nativeFixture>
    expect(fixture.prebuilds).toEqual(nativeFixture(true).prebuilds)
    const nativePackage = JSON.parse(readFileSync(join(repoRoot, "packages/omo-native/package.json"), "utf8"))
    expect(binaryBuilder.loadReleaseBinaryTargets(fixture)).toEqual(RELEASE_BINARY_TARGETS)
    expect(
      RELEASE_BINARY_TARGETS.every((target) => target.enginePin === nativePackage.dependencies["@code-yeongyu/senpi"]),
    ).toBe(true)
    for (const prebuild of Object.values(fixture.prebuilds)) {
      expect(Object.keys(prebuild.targets).sort()).toEqual(RELEASE_BINARY_TARGETS.map((entry) => entry.target).sort())
    }
  })

  test("#given the native fixture #when loaded #then available entries resolve to the engine pin", () => {
    const fixture = nativeFixture()
    fixture.prebuilds.senpi_grep.targets["darwin-arm64"]!.available = true
    const target = binaryBuilder.loadReleaseBinaryTargets(fixture, "1.2.3-test")[0]!
    expect(target.nativePrebuilds).toEqual([
      { fileStem: "senpi_pty", packageName: "@code-yeongyu/senpi-pty", pin: "1.2.3-test", host: "darwin-arm64" },
      { fileStem: "senpi_grep", packageName: "@code-yeongyu/senpi", pin: "1.2.3-test", host: "darwin-arm64" },
    ])
    expect(target.enginePin).toBe("1.2.3-test")
  })

  test("#given the old fixture shape #when loaded #then it is rejected instead of silently dropping native prebuilds", () => {
    const oldFixture = {
      ptyPin: "2026.8.24",
      packageName: "@code-yeongyu/senpi-pty",
      targets: { "darwin-arm64": { ptyAvailable: true, prebuildHost: "darwin-arm64" } },
    }
    expect(() => binaryBuilder.loadReleaseBinaryTargets(oldFixture)).toThrow(/prebuilds/)
  })

  test("#given unavailable native entries with known hosts #when loaded #then they do not require payload files", () => {
    const targets = binaryBuilder.loadReleaseBinaryTargets(nativeFixture())
    expect(targets[0]!.nativePrebuilds.map((entry) => entry.fileStem)).toEqual(["senpi_pty"])
    expect(targets.slice(1).every((target) => target.nativePrebuilds.length === 0)).toBe(true)
  })

  test("#given a missing native target #when loaded #then it fails naming the package and target", () => {
    const fixture = nativeFixture()
    delete fixture.prebuilds.senpi_grep.targets["linux-x64"]
    expect(() => binaryBuilder.loadReleaseBinaryTargets(fixture)).toThrow(/senpi_grep.*linux-x64/)
  })

  test("#given an available entry without a host #when loaded #then it is rejected", () => {
    const fixture = nativeFixture()
    fixture.prebuilds.senpi_grep.targets["linux-x64-musl"]!.available = true
    expect(() => binaryBuilder.loadReleaseBinaryTargets(fixture)).toThrow(/prebuildHost/)
  })

  test("#given baseline and musl targets #when their native hosts are inspected #then baseline shares the base host and musl never uses glibc", () => {
    const fixture = JSON.parse(
      readFileSync(join(scriptDir, "release-binary-native-fixture.json"), "utf8"),
    ) as ReturnType<typeof nativeFixture>
    for (const prebuild of Object.values(fixture.prebuilds)) {
      const hosts = Object.entries(prebuild.targets).map(([target, entry]) => [target, entry.prebuildHost])
      expect(Object.fromEntries(hosts)).toEqual(PREBUILD_HOSTS)
      for (const [target, entry] of Object.entries(prebuild.targets)) {
        if (target.endsWith("-baseline")) {
          expect(entry.prebuildHost).toBe(prebuild.targets[target.replace(/-baseline$/, "")]!.prebuildHost)
        }
        if (target.includes("-musl")) {
          expect(entry.prebuildHost).toBeNull()
          expect(entry.available).toBe(false)
        }
      }
    }
  })
})

describe("embedded asset naming", () => {
  test("#given a sidecar relative path #when embedded and read back #then the round trip is lossless", () => {
    // given
    const relPaths = [
      "package.json",
      "theme/dark.json",
      "node_modules/@code-yeongyu/senpi-codemode/package.json",
      "plugin/skills/ast-grep/SKILL.md",
      "native/prebuilds/darwin-arm64/senpi_pty.darwin-arm64.node",
      "native/prebuilds/darwin-arm64/senpi_grep.darwin-arm64.node",
    ]

    // when
    const roundTripped = relPaths.map((relPath) => relPathForEmbeddedName(embeddedNameForRelPath(relPath)))

    // then
    expect(roundTripped).toEqual(relPaths)
    expect(embeddedNameForRelPath("theme/dark.json")).toBe(`${EMBEDDED_PAYLOAD_ROOT}/theme/dark.json`)
  })

  test("#given an embedded name outside the payload root #when mapped #then it is rejected as non-payload", () => {
    // given
    const foreign = "some-other-root/theme/dark.json"

    // when
    const mapped = relPathForEmbeddedName(foreign)

    // then
    expect(mapped).toBeUndefined()
  })
})

describe("stamped package.json", () => {
  test("#given an omo-ai version #when the sidecar package.json is stamped #then name and version match the contract", () => {
    // given
    const omoAiVersion = "9.9.9-0.test"

    // when
    const stamped = JSON.parse(createStampedPackageJson(omoAiVersion)) as Record<string, unknown>

    // then
    expect(stamped.name).toBe("omo")
    expect(stamped.version).toBe(omoAiVersion)
  })
})

describe("runtime manifest", () => {
  test("#given a staged payload #when the manifest is built #then every file has relPath, sha256, mode and size", async () => {
    // given
    const stageDir = makeTempDir("omo-manifest-")
    mkdirSync(join(stageDir, "theme"), { recursive: true })
    writeFileSync(join(stageDir, "theme", "dark.json"), "{}\n", "utf8")
    writeFileSync(join(stageDir, "package.json"), createStampedPackageJson("1.2.3"), "utf8")

    // when
    const manifest = await buildRuntimeManifest(stageDir, {
      omoAiVersion: "1.2.3",
      enginePin: "2026.8.24",
    })

    // then
    expect(manifest.omoAiVersion).toBe("1.2.3")
    expect(manifest.enginePin).toBe("2026.8.24")
    expect(manifest.manifestSha).toMatch(/^[0-9a-f]{64}$/)
    expect(manifest.entries.map((entry) => entry.relPath).sort()).toEqual(["package.json", "theme/dark.json"])
    for (const entry of manifest.entries) {
      expect(entry.sha256).toMatch(/^[0-9a-f]{64}$/)
      expect(entry.size).toBeGreaterThan(0)
      expect(typeof entry.mode).toBe("number")
    }
    rmSync(stageDir, { recursive: true, force: true })
  })

  test("#given the same payload staged twice #when manifests are built #then manifestSha is deterministic", async () => {
    // given
    const first = makeTempDir("omo-manifest-a-")
    const second = makeTempDir("omo-manifest-b-")
    for (const dir of [first, second]) {
      mkdirSync(join(dir, "theme"), { recursive: true })
      writeFileSync(join(dir, "theme", "dark.json"), "{}\n", "utf8")
    }

    // when
    const options = { omoAiVersion: "1.2.3", enginePin: "2026.8.24" }
    const manifestA = await buildRuntimeManifest(first, options)
    const manifestB = await buildRuntimeManifest(second, options)

    // then
    expect(manifestA.manifestSha).toBe(manifestB.manifestSha)
    rmSync(first, { recursive: true, force: true })
    rmSync(second, { recursive: true, force: true })
  })
})

describe("embedded runtime manifest file", () => {
  test("#given a musl target #when the manifest file is written #then it names that release asset flavor outside the digest", async () => {
    const stageDir = makeTempDir("omo-manifest-target-")
    writeFileSync(join(stageDir, "package.json"), createStampedPackageJson("1.2.3"), "utf8")
    const manifest = await buildRuntimeManifest(stageDir, { omoAiVersion: "1.2.3", enginePin: "2026.8.24" })

    const written = JSON.parse(runtimeManifestFileContent(manifest, "linux-x64-musl"))

    expect(written.releaseTarget).toBe("linux-x64-musl")
    expect(written.marker).toBe("OMO_RUNTIME_MANIFEST_V1")
    expect(written.manifestSha).toBe(manifest.manifestSha)
    rmSync(stageDir, { recursive: true, force: true })
  })
})

describe("size budget", () => {
  test("#given a synthetic oversize binary #when the budget is enforced #then it fails loud naming the target", () => {
    // given
    const stageDir = makeTempDir("omo-size-")
    const binaryPath = join(stageDir, "omo-darwin-arm64")
    writeFileSync(binaryPath, "x".repeat(4096), "utf8")

    // when
    const oversize = (): void => {
      assertBinarySizeBudget("darwin-arm64", binaryPath, { maxBytes: 4095 })
    }
    const withinBudget = (): void => {
      assertBinarySizeBudget("darwin-arm64", binaryPath)
    }

    // then
    expect(oversize).toThrow(/darwin-arm64: 4096 bytes > 4095 bytes/)
    expect(withinBudget).not.toThrow()
    expect(MAX_BINARY_BYTES).toBe(275 * 1024 * 1024)
    rmSync(stageDir, { recursive: true, force: true })
  })

  test("#given a binary within 5 MiB of the budget #when headroom is reported #then the line is a warning annotation naming the target", () => {
    // given
    const near = MAX_BINARY_BYTES - BINARY_HEADROOM_WARN_BYTES + 1
    const roomy = MAX_BINARY_BYTES - BINARY_HEADROOM_WARN_BYTES

    // when
    const nearLine = reportBinaryHeadroom("linux-x64", near)
    const roomyLine = reportBinaryHeadroom("linux-x64", roomy)

    // then
    expect(nearLine.startsWith("::warning::")).toBe(true)
    expect(nearLine).toContain("linux-x64")
    expect(roomyLine.startsWith("::warning::")).toBe(false)
    expect(roomyLine).toContain("5.00 MiB headroom")
  })
})

describe("native prebuild staging", () => {
  for (const fileStem of ["senpi_pty", "senpi_grep"] as const) {
    const entry = {
      fileStem,
      packageName: fileStem === "senpi_pty" ? "@code-yeongyu/senpi-pty" : "@code-yeongyu/senpi",
      pin: "1.2.3-test",
      host: "darwin-arm64",
    }
    const relPath = `native/prebuilds/${entry.host}/${entry.fileStem}.${entry.host}.node`

    test(`#given local ${fileStem} #when staged #then only its exact file is copied without packing`, () => {
      const root = makeTempDir("omo-local-prebuild-")
      try {
        const packageDir = join(root, "local")
        const stageDir = join(root, "stage")
        stageParityFixture(packageDir, [relPath, "native/prebuilds/darwin-arm64/unrelated.node"])
        const staged = new Set<string>()
        binaryBuilder.stageNativePrebuild(entry, stageDir, staged, {
          resolvePackageDir: () => packageDir,
          runCommand: unexpectedPack,
        })
        expect([...staged]).toEqual([relPath])
        expect(collectStagedFiles(stageDir)).toEqual([relPath])
        expect(readFileSync(join(stageDir, relPath))).toEqual(readFileSync(join(packageDir, relPath)))
        expect(statSync(join(stageDir, relPath)).mode & 0o777).toBe(statSync(join(packageDir, relPath)).mode & 0o777)
      } finally {
        rmSync(root, { recursive: true, force: true })
      }
    })

    test(`#given ${fileStem} absent locally #when staged #then npm packs its own package and pin and extracts its file`, () => {
      const root = makeTempDir("omo-packed-prebuild-")
      try {
        const archiveRoot = join(root, "archive")
        stageParityFixture(join(archiveRoot, "package"), [relPath, "native/prebuilds/darwin-arm64/unrelated.node"])
        const dependencies = packedPrebuildDependencies(
          join(root, "missing"),
          archiveRoot,
          `${entry.packageName}@${entry.pin}`,
        )
        const staged = new Set<string>()
        binaryBuilder.stageNativePrebuild(entry, join(root, "stage"), staged, dependencies)
        expect(dependencies.commands).toEqual(["npm", "tar"])
        expect([...staged]).toEqual([relPath])
        expect(collectStagedFiles(join(root, "stage"))).toEqual([relPath])
        expect(readFileSync(join(root, "stage", relPath))).toEqual(readFileSync(join(archiveRoot, "package", relPath)))
      } finally {
        rmSync(root, { recursive: true, force: true })
      }
    })

    test(`#given available ${fileStem} with a missing file #when the host directory exists #then staging fails loudly`, () => {
      const root = makeTempDir("omo-missing-prebuild-")
      try {
        const archiveRoot = join(root, "archive")
        const localDir = join(root, "local")
        // A directory or a neighboring addon is not proof that the promised file exists.
        const otherFile = "native/prebuilds/darwin-arm64/unrelated.node"
        stageParityFixture(localDir, [otherFile])
        stageParityFixture(join(archiveRoot, "package"), [otherFile])
        const dependencies = packedPrebuildDependencies(localDir, archiveRoot, `${entry.packageName}@${entry.pin}`)
        const staged = new Set<string>()
        expect(() => binaryBuilder.stageNativePrebuild(entry, join(root, "stage"), staged, dependencies)).toThrow(
          `missing required sidecar source: ${relPath}`,
        )
        expect(dependencies.commands).toEqual(["npm", "tar"])
        expect([...staged]).toEqual([])
        expect(existsSync(join(root, "stage", relPath))).toBe(false)
      } finally {
        rmSync(root, { recursive: true, force: true })
      }
    })
  }

  test("#given the installed packages #when the native fixture is compared #then it promises every host they ship", () => {
    const onDisk: unknown = JSON.parse(readFileSync(join(scriptDir, "release-binary-native-fixture.json"), "utf8"))
    expect(() => binaryBuilder.assertNativeFixtureCoversShippedPrebuilds(onDisk)).not.toThrow()
    expect(() => binaryBuilder.assertNativeFixtureCoversShippedPrebuilds(nativeFixture())).toThrow(
      /senpi_pty.*darwin-x64, linux-arm64, linux-x64, win32-arm64, win32-x64/,
    )
  })

  test("#given installed packages without prebuilds #when the native fixture is compared #then the registry fallback stays open", () => {
    const root = makeTempDir("omo-no-prebuilds-")
    try {
      expect(() => binaryBuilder.assertNativeFixtureCoversShippedPrebuilds(nativeFixture(), () => root)).not.toThrow()
    } finally {
      rmSync(root, { recursive: true, force: true })
    }
  })

  test("#given an installed PTY alias #when staged #then local resolution avoids the registry", () => {
    const root = makeTempDir("omo-installed-prebuild-")
    try {
      const staged = new Set<string>()
      for (const target of RELEASE_BINARY_TARGETS) {
        const entry = target.nativePrebuilds.find((prebuild) => prebuild.fileStem === "senpi_pty")
        if (entry !== undefined) {
          binaryBuilder.stageNativePrebuild(entry, root, staged, { runCommand: unexpectedPack })
        }
      }
      expect([...staged].sort()).toEqual(
        ["darwin-arm64", "darwin-x64", "linux-arm64", "linux-x64", "win32-arm64", "win32-x64"].map(
          (host) => `native/prebuilds/${host}/senpi_pty.${host}.node`,
        ),
      )
    } finally {
      rmSync(root, { recursive: true, force: true })
    }
  })
})

describe("sidecar parity set", () => {
  test("#given the host target #when the expected sidecar set is resolved #then it unions engine assets, plugin payload, pty and the stamped package.json", () => {
    // given
    const target = RELEASE_BINARY_TARGETS.find((entry) => entry.target === "darwin-arm64")
    expect(target).toBeDefined()

    // when
    const relPaths = resolveExpectedSidecarRelPaths(target!)

    // then
    expect(relPaths).toContain("package.json")
    expect(relPaths).toContain("theme/dark.json")
    expect(relPaths).toContain("assets/clankolas.png")
    expect(relPaths).toContain("export-html/template.html")
    expect(relPaths).toContain("export-html/vendor/marked.min.js")
    expect(relPaths).toContain("photon_rs_bg.wasm")
    expect(relPaths.some((relPath) => relPath.startsWith("docs/"))).toBe(true)
    expect(relPaths.some((relPath) => relPath.startsWith("examples/"))).toBe(true)
    expect(relPaths.some((relPath) => relPath.startsWith("vendor/"))).toBe(true)
    expect(relPaths).toContain("node_modules/@code-yeongyu/senpi-codemode/package.json")
    expect(relPaths).toContain("plugin/extensions/omo.js")
    expect(relPaths).toContain("plugin/skills/ast-grep/SKILL.md")
    expect(relPaths).toContain("native/prebuilds/darwin-arm64/senpi_pty.darwin-arm64.node")
  })

  test("#given an available grep entry #when expected paths are resolved #then its exact file is required even before installation", () => {
    const target = RELEASE_BINARY_TARGETS[0]!
    const relPaths = resolveExpectedSidecarRelPaths({
      ...target,
      nativePrebuilds: [
        ...target.nativePrebuilds,
        { fileStem: "senpi_grep", packageName: "@code-yeongyu/senpi", pin: target.enginePin, host: "darwin-arm64" },
      ],
    })
    expect(relPaths).toContain("native/prebuilds/darwin-arm64/senpi_pty.darwin-arm64.node")
    expect(relPaths).toContain("native/prebuilds/darwin-arm64/senpi_grep.darwin-arm64.node")
    expect(relPaths.filter((path) => path.startsWith("native/prebuilds/"))).toHaveLength(5)
    expect(relPaths).toContain("native/prebuilds/darwin-arm64/senpi-desktop-engine")
    expect(relPaths).toContain("native/prebuilds/darwin-arm64/omo-memory-file-helper")
    expect(relPaths).toContain("native/prebuilds/darwin-arm64/omo-engine-trust-helper")
  })

  test("#given a native-addon-absent target #when expected paths are resolved #then the desktop engine remains required", () => {
    // given
    const target = RELEASE_BINARY_TARGETS.find((entry) => entry.target === "linux-x64")
    expect(target).toBeDefined()

    // when
    const relPaths = resolveExpectedSidecarRelPaths({ ...target!, nativePrebuilds: [] })

    // then
    expect(relPaths.filter((relPath) => relPath.startsWith("native/prebuilds/"))).toEqual([
      "native/prebuilds/linux-x64/omo-memory-file-helper",
      "native/prebuilds/linux-x64/senpi-desktop-engine",
    ])
    expect(relPaths).toContain("package.json")
  })
})

// Release contract (omo#10762): the engine trust helper ships on the Darwin and Windows hosts only, hashed in the
// runtime manifest the compiled binary verifies at extraction, and a promised helper that is missing fails the build.
describe("engine trust helper payload", () => {
  const helperHosts: Readonly<Record<string, string | null>> = {
    "darwin-arm64": "native/prebuilds/darwin-arm64/omo-engine-trust-helper",
    "darwin-x64": "native/prebuilds/darwin-x64/omo-engine-trust-helper",
    "darwin-x64-baseline": "native/prebuilds/darwin-x64/omo-engine-trust-helper",
    "linux-x64": null,
    "linux-x64-baseline": null,
    "linux-arm64": null,
    "linux-x64-musl": null,
    "linux-x64-musl-baseline": null,
    "linux-arm64-musl": null,
    "windows-x64": "native/prebuilds/win32-x64/omo-engine-trust-helper.exe",
    "windows-x64-baseline": "native/prebuilds/win32-x64/omo-engine-trust-helper.exe",
    "windows-arm64": "native/prebuilds/win32-arm64/omo-engine-trust-helper.exe",
  }

  test("#given every release target #when expected paths are resolved #then only Darwin and Windows promise the helper", () => {
    expect(RELEASE_BINARY_TARGETS.map((target) => target.target)).toEqual(Object.keys(helperHosts))
    for (const target of RELEASE_BINARY_TARGETS) {
      const promised = resolveExpectedSidecarRelPaths(target).filter((relPath) =>
        relPath.includes("omo-engine-trust-helper"),
      )
      const expected = helperHosts[target.target]
      expect(promised, target.target).toEqual(expected === null || expected === undefined ? [] : [expected])
    }
  })

  test("#given a staged Windows helper #when the manifest is built #then it is an executable entry carrying the helper's sha256", async () => {
    const root = makeTempDir("omo-trust-helper-manifest-")
    try {
      const helper = engineTrustHelperTarget("windows-arm64")
      const engine = desktopEngineTarget("windows-arm64")
      if (helper.source === null || helper.payload === null || engine.source === null)
        throw new Error("available target expected")
      stageParityFixture(root, [helper.source, engine.source])
      const bytes = readFileSync(join(root, helper.source))
      const stageDir = join(root, "stage")

      expect(stageCompiledDesktopEngine("windows-arm64", stageDir, root)).toBe(engine.payload)
      expect(stageCompiledEngineTrustHelper("windows-arm64", stageDir, root)).toBe(helper.payload)
      const manifest = await buildRuntimeManifest(stageDir, { omoAiVersion: "1.2.3", enginePin: "2026.8.24" })

      expect(manifest.entries.find((entry) => entry.relPath === helper.payload)).toEqual({
        relPath: "native/prebuilds/win32-arm64/omo-engine-trust-helper.exe",
        sha256: createHash("sha256").update(bytes).digest("hex"),
        mode: 0o755,
        size: bytes.byteLength,
      })
      expect(stageCompiledEngineTrustHelper("linux-arm64", stageDir, root)).toBeNull()
    } finally {
      rmSync(root, { recursive: true, force: true })
    }
  })

  test("#given a target whose helper was not built #when the payload is staged #then the build fails before the plugin build", () => {
    for (const name of ["darwin-x64-baseline", "windows-x64"]) {
      const root = makeTempDir("omo-trust-helper-missing-")
      try {
        const target = RELEASE_BINARY_TARGETS.find((entry) => entry.target === name)
        const engine = desktopEngineTarget(name)
        if (target === undefined || engine.source === null) throw new Error(`${name} target expected`)
        // Every other promised sidecar is present, so the trust helper is the only missing one.
        const keychain = keychainHelperPayload(name) === null ? [] : [KEYCHAIN_HELPER_SOURCE]
        stageParityFixture(root, [engine.source, ...keychain])

        const stage = (): void => {
          stageSidecarPayload(target, join(root, "stage"), "1.0.0", undefined, root)
        }

        expect(stage).toThrow(new RegExp(`missing required engine trust helper for ${name}:.*omo-engine-trust-helper`))
        expect(existsSync(join(root, "stage", "plugin"))).toBe(false)
      } finally {
        rmSync(root, { recursive: true, force: true })
      }
    }
  })
})

// Release contract (omo#10391): the git job helper ships on the Windows hosts only, hashed in the runtime manifest, and
// a promised helper that is missing fails the build before the plugin build.
describe("git job helper payload", () => {
  test("#given every release target #when expected paths are resolved #then only Windows promises the helper", () => {
    for (const target of RELEASE_BINARY_TARGETS) {
      const promised = resolveExpectedSidecarRelPaths(target).filter((relPath) =>
        relPath.includes("omo-git-job-helper"),
      )
      const host = target.target === "windows-arm64" ? "win32-arm64" : "win32-x64"
      const expected = target.target.startsWith("windows-") ? [`native/prebuilds/${host}/omo-git-job-helper.exe`] : []
      expect(promised, target.target).toEqual(expected)
    }
  })

  test("#given a staged Windows helper #when the manifest is built #then it is an executable entry carrying the helper's sha256", async () => {
    const root = makeTempDir("omo-git-job-helper-manifest-")
    try {
      const helper = gitJobHelperTarget("windows-x64-baseline")
      if (helper.source === null || helper.payload === null) throw new Error("available target expected")
      stageParityFixture(root, [helper.source])
      const bytes = readFileSync(join(root, helper.source))
      const stageDir = join(root, "stage")

      expect(stageCompiledGitJobHelper("windows-x64-baseline", stageDir, root)).toBe(helper.payload)
      const manifest = await buildRuntimeManifest(stageDir, { omoAiVersion: "1.2.3", enginePin: "2026.8.24" })

      expect(manifest.entries.find((entry) => entry.relPath === helper.payload)).toEqual({
        relPath: "native/prebuilds/win32-x64/omo-git-job-helper.exe",
        sha256: createHash("sha256").update(bytes).digest("hex"),
        mode: 0o755,
        size: bytes.byteLength,
      })
      expect(stageCompiledGitJobHelper("darwin-arm64", stageDir, root)).toBeNull()
    } finally {
      rmSync(root, { recursive: true, force: true })
    }
  })

  test("#given a Windows target whose helper was not built #when the payload is staged #then the build fails before the plugin build", () => {
    const root = makeTempDir("omo-git-job-helper-missing-")
    try {
      const target = RELEASE_BINARY_TARGETS.find((entry) => entry.target === "windows-arm64")
      const engine = desktopEngineTarget("windows-arm64")
      const trust = engineTrustHelperTarget("windows-arm64")
      if (target === undefined || engine.source === null || trust.source === null)
        throw new Error("windows-arm64 target expected")
      // Every other promised sidecar is present, so the git job helper is the only missing one.
      stageParityFixture(root, [engine.source, trust.source])

      const stage = (): void => {
        stageSidecarPayload(target, join(root, "stage"), "1.0.0", undefined, root)
      }

      expect(stage).toThrow(/missing required git job helper for windows-arm64:.*omo-git-job-helper\.exe/)
      expect(existsSync(join(root, "stage", "plugin"))).toBe(false)
    } finally {
      rmSync(root, { recursive: true, force: true })
    }
  })
})

// Release contract (omo#16293): the memory file helper ships wherever the desktop engine does, hashed in the runtime
// manifest, and a missing one fails the build before the plugin build.
describe("memory file helper payload", () => {
  test("#given every release target #when expected paths are resolved #then each one with an engine promises the helper", () => {
    for (const target of RELEASE_BINARY_TARGETS) {
      const promised = resolveExpectedSidecarRelPaths(target).filter((relPath) =>
        relPath.includes("memory-file-helper"),
      )
      const engine = desktopEngineTarget(target.target).payload
      const expected = engine === null ? [] : [engine.replace("senpi-desktop-engine", "omo-memory-file-helper")]
      expect(promised, target.target).toEqual(expected)
    }
  })

  test("#given a staged helper #when the manifest is built #then it is an executable entry carrying the helper's sha256", async () => {
    const root = makeTempDir("omo-memory-file-helper-manifest-")
    try {
      const helper = memoryFileHelperTarget("linux-arm64")
      if (helper.source === null || helper.payload === null) throw new Error("available target expected")
      stageParityFixture(root, [helper.source])
      const bytes = readFileSync(join(root, helper.source))
      const stageDir = join(root, "stage")

      expect(stageCompiledMemoryFileHelper("linux-arm64", stageDir, root)).toBe(helper.payload)
      const manifest = await buildRuntimeManifest(stageDir, { omoAiVersion: "1.2.3", enginePin: "2026.8.24" })

      expect(manifest.entries.find((entry) => entry.relPath === helper.payload)).toEqual({
        relPath: "native/prebuilds/linux-arm64/omo-memory-file-helper",
        sha256: createHash("sha256").update(bytes).digest("hex"),
        mode: 0o755,
        size: bytes.byteLength,
      })
      expect(stageCompiledMemoryFileHelper("linux-arm64-musl", stageDir, root)).toBeNull()
    } finally {
      rmSync(root, { recursive: true, force: true })
    }
  })

  test("#given a target whose helper was not built #when the payload is staged #then the build fails before the plugin build", () => {
    const root = makeTempDir("omo-memory-file-helper-missing-")
    try {
      const target = RELEASE_BINARY_TARGETS.find((entry) => entry.target === "linux-x64")
      const engine = desktopEngineTarget("linux-x64")
      if (target === undefined || engine.source === null) throw new Error("linux-x64 target expected")
      stageParityFixture(root, [engine.source])

      const stage = (): void => {
        stageSidecarPayload(target, join(root, "stage"), "1.0.0", undefined, root)
      }

      expect(stage).toThrow(/missing required memory file helper for linux-x64:.*omo-memory-file-helper/)
      expect(existsSync(join(root, "stage", "plugin"))).toBe(false)
    } finally {
      rmSync(root, { recursive: true, force: true })
    }
  })
})

describe("embedded manifest parity (darwin-arm64)", () => {
  const builtBinary = join(repoRoot, ".omo", "release-binaries", "omo-darwin-arm64")

  test("#given the darwin-arm64 sidecar payload #when embedded and probed #then the embedded set equals the expected parity set", async () => {
    // given
    const target = RELEASE_BINARY_TARGETS.find((entry) => entry.target === "darwin-arm64")!
    const stageRoot = makeTempDir("omo-parity-")
    const stageDir = join(stageRoot, "omo-runtime")
    const expectedRelPaths = resolveExpectedSidecarRelPaths(target)
    stageParityFixture(stageDir, expectedRelPaths)
    const manifest = await buildRuntimeManifest(stageDir, {
      omoAiVersion: "0.0.0-0.test",
      enginePin: target.enginePin,
    })
    writeFileSync(join(stageDir, RUNTIME_MANIFEST_REL_PATH), `${JSON.stringify(manifest)}\n`, "utf8")

    // when
    const embedded = reportEmbeddedPayload(stageDir)

    // then
    const embeddedRelPaths = embedded.relPaths
      .filter((relPath) => relPath !== RUNTIME_MANIFEST_REL_PATH)
      .slice()
      .sort()
    expect(embeddedRelPaths).toEqual(expectedRelPaths.slice().sort())
    expect(embedded.manifest.enginePin).toBe(target.enginePin)
    expect(embedded.manifest.omoAiVersion).toBe("0.0.0-0.test")
    rmSync(stageRoot, { recursive: true, force: true })
  }, 900_000)

  test.skipIf(!existsSync(builtBinary))(
    "#given the built darwin-arm64 binary #when measured #then it stays within the size budget",
    () => {
      // given / when
      const size = statSync(builtBinary).size

      // then
      expect(size).toBeLessThanOrEqual(MAX_BINARY_BYTES)
    },
  )

  // #13440: a plain build parses the whole bundled graph on every launch. Measured --version, plain vs bytecode depth 1:
  // Linux x64 827-1027 ms vs 182-235 ms (load1 ~30), darwin-arm64 211-236 ms vs 33-34 ms. Each bound sits between the two
  // with room for a loaded runner, so the plain build fails it and the bytecode build passes. It runs only where a release
  // binary for this host was built into .omo/release-binaries (a local release build); no CI lane builds there first.
  const muslHost = process.platform === "linux" && existsSync("/etc/alpine-release")
  const hostBinary = join(
    repoRoot,
    ".omo",
    "release-binaries",
    `omo-${process.platform === "win32" ? "windows" : process.platform}-${process.arch}${muslHost ? "-musl" : ""}${process.platform === "win32" ? ".exe" : ""}`,
  )
  test.skipIf(!existsSync(hostBinary))(
    "#given the built binary for this host #when it answers --version #then the fastest of three starts is under the bytecode bound",
    () => {
      // given: an isolated home, so the binary's first run provisions into a scratch runtime directory and never touches
      // the user's real ~/.omo (its runtime payload, executable and legacy credentials).
      const home = makeTempDir("omo-bytecode-timing-")
      const env = { ...process.env, HOME: home, USERPROFILE: home, XDG_CONFIG_HOME: join(home, ".config") }
      const starts: number[] = []

      // when
      for (let run = 0; run < 3; run++) {
        const started = performance.now()
        const answered = spawnSync(hostBinary, ["--version"], { encoding: "utf8", env })
        starts.push(performance.now() - started)
        expect(answered.status).toBe(0)
      }

      // then
      expect(Math.min(...starts)).toBeLessThan(process.platform === "darwin" ? 120 : 450)
      rmSync(home, { recursive: true, force: true })
    },
    30_000,
  )
})

describe("engine graph bundling", () => {
  test("#given the compiled OMO entry #when its engine imports are inspected #then both are the literal exported engine CLI subpath", () => {
    // given
    const compileEntrySource = readFileSync(join(repoRoot, "packages", "omo-native", "compile-entry.ts"), "utf8")

    // when
    const engineImports = compileEntrySource.match(/import\("@code-yeongyu\/senpi\/cli"\)/g)

    // then
    expect(engineImports).toHaveLength(2)
  })

  test("#given real bun build output #when parsed #then the module count is extracted", () => {
    // given
    const output = "\n [447ms]  bundle  3995 modules\n\n [132ms]  compile  /tmp/x\n"

    // when / then
    expect(parseBundledModuleCount(output)).toBe(3995)
    expect(assertEngineGraphBundled(output)).toBe(3995)
  })

  test("#given output without a module-count line #when asserted #then the build fails loud rather than guessing", () => {
    // given
    const output = "\n [132ms]  compile  /tmp/x\n"

    // when / then
    expect(parseBundledModuleCount(output)).toBeUndefined()
    expect(() => assertEngineGraphBundled(output)).toThrow(/could not read the bundled module count/)
  })

  test("#given an engine-less bundle #when asserted #then it fails naming the literal-import requirement", () => {
    // given - a launcher-only graph, as produced when the entry's import loses
    // static traceability through a const indirection or runtime-resolved URL
    const output = "\n   [4ms]  bundle  7 modules\n"

    // when / then
    expect(() => assertEngineGraphBundled(output)).toThrow(/engine graph is missing.*inline string literal/s)
  })

  test("#given the engine floor #when compared to both observed shapes #then it separates them", () => {
    // given - measured: engine-bundled ≈ 4001 modules, launcher-only ≈ 7
    // when / then
    expect(ENGINE_MINIMUM_MODULES).toBeLessThan(4001)
    expect(ENGINE_MINIMUM_MODULES).toBeGreaterThan(7)
  })
})

// Regression: this list mirrors build-omo-native's payload allowlist by hand, so a directory added
// there (skills-conditional) silently stayed out of the compiled binary's embedded plugin.
describe("plugin payload mirror", () => {
  test("#given the native payload lists #when compared with the binary's copies #then both stay identical", () => {
    // when / then
    expect(PLUGIN_PAYLOAD_DIRECTORIES).toEqual(PAYLOAD_DIRECTORIES)
    expect(PLUGIN_PAYLOAD_FILES).toEqual(PAYLOAD_FILES)
  })
})

describe("staged file collection", () => {
  test("#given a nested stage directory #when collected #then relative POSIX paths are returned sorted", () => {
    // given
    const stageDir = makeTempDir("omo-collect-")
    mkdirSync(join(stageDir, "b", "c"), { recursive: true })
    writeFileSync(join(stageDir, "b", "c", "two.txt"), "2", "utf8")
    writeFileSync(join(stageDir, "a.txt"), "1", "utf8")

    // when
    const collected = collectStagedFiles(stageDir)

    // then
    expect(collected).toEqual(["a.txt", "b/c/two.txt"])
    expect(readdirSync(stageDir).length).toBe(2)
    rmSync(stageDir, { recursive: true, force: true })
  })
})

describe("omob build info stamping", () => {
  const buildInfo = {
    command: "omob",
    omo: {
      commit: "c6e7dd7fb0f993336ed61c62acc5d55c6ada8bfc",
      committedAt: "2026-09-04T10:17:49+09:00",
      branch: "dev",
    },
    engine: {
      commit: "7fd18dfeec7a7db89a983b2c3cb90835b8c3c5f7",
      committedAt: "2026-09-04T10:49:12+09:00",
      branch: "main",
    },
  }

  test("#given build info #when the sidecar package.json is stamped #then it carries omoBuild", () => {
    const stamped = JSON.parse(createStampedPackageJson("0.0.0-omob.c6e7dd7.7fd18df", buildInfo)) as Record<
      string,
      unknown
    >
    expect(stamped.omoBuild).toEqual(buildInfo)
  })

  test("#given no build info #when stamped #then the release shape stays byte-identical", () => {
    expect(createStampedPackageJson("9.9.9-0.test")).toBe(
      `${JSON.stringify({ name: "omo", version: "9.9.9-0.test" }, null, 2)}\n`,
    )
  })

  test("#given a senpi-package engineBuild #when stamped #then package.json carries engineBuild", () => {
    const engineBuild = {
      scheme: "epoch" as const,
      epoch: 1788486552,
      sha7: "7fd18df",
      source: "senpi-package" as const,
    }
    const stamped = JSON.parse(createStampedPackageJson("9.9.9-0.test", undefined, engineBuild)) as Record<
      string,
      unknown
    >
    expect(stamped.engineBuild).toEqual(engineBuild)
    expect(stamped).not.toHaveProperty("omoBuild")
  })

  test("#given build info #when the runtime manifest is built #then it records build info and changes the digest", async () => {
    const stageDir = makeTempDir("omo-manifest-buildinfo-")
    mkdirSync(join(stageDir, "theme"), { recursive: true })
    writeFileSync(join(stageDir, "theme", "dark.json"), "{}\n")
    const bare = await buildRuntimeManifest(stageDir, { omoAiVersion: "1.2.3", enginePin: "2026.8.24" })
    const stamped = await buildRuntimeManifest(stageDir, { omoAiVersion: "1.2.3", enginePin: "2026.8.24", buildInfo })
    expect(stamped.buildInfo).toEqual(buildInfo)
    expect(stamped.manifestSha).not.toBe(bare.manifestSha)
  })

  test("#given no build info #when the runtime manifest is built #then its key order matches the release contract", async () => {
    const stageDir = makeTempDir("omo-manifest-keyorder-")
    mkdirSync(join(stageDir, "theme"), { recursive: true })
    writeFileSync(join(stageDir, "theme", "dark.json"), "{}\n")

    const bare = await buildRuntimeManifest(stageDir, { omoAiVersion: "1.2.3", enginePin: "2026.8.24" })

    // release manifest key order — a reordering would change the embedded JSON bytes
    expect(Object.keys(bare)).toEqual(["omoAiVersion", "enginePin", "manifestSha", "entries"])
    expect("buildInfo" in bare).toBe(false)
  })
})

describe("engine build identity compile defines", () => {
  const senpiPackage = { name: "@code-yeongyu/senpi", version: "2026.9.17" }
  const versionDefine = ["--define", 'SENPI_ENGINE_VERSION="2026.9.17"']
  const buildInfo = {
    command: "omob",
    omo: {
      commit: "c6e7dd7fb0f993336ed61c62acc5d55c6ada8bfc",
      committedAt: "2026-09-04T10:17:49+09:00",
      branch: "dev",
    },
    engine: {
      commit: "7fd18dfeec7a7db89a983b2c3cb90835b8c3c5f7",
      committedAt: "2026-09-04T10:49:12+09:00",
      branch: "main",
    },
  }

  test("#given buildInfo #when compile defines are resolved #then SENPI_BUILD_EPOCH and SENPI_BUILD_SHA7 are present", () => {
    const args = binaryBuilder.compileDefinesForOmoBinary({ buildInfo, senpiPackage })
    expect(args).toEqual([
      "--define",
      "SENPI_BUILD_EPOCH=1788486552",
      "--define",
      'SENPI_BUILD_SHA7="7fd18df"',
      ...versionDefine,
    ])
  })

  test("#given no buildInfo and no senpi git metadata #when compile defines are resolved #then only the version define is emitted", () => {
    expect(binaryBuilder.compileDefinesForOmoBinary({ senpiPackage })).toEqual(versionDefine)
  })

  test("#given no buildInfo and senpi gitHead plus committedAt #when compile defines are resolved #then they come from the package", () => {
    const args = binaryBuilder.compileDefinesForOmoBinary({
      senpiPackage: {
        name: "@code-yeongyu/senpi",
        version: "2026.9.17",
        gitHead: "7fd18dfeec7a7db89a983b2c3cb90835b8c3c5f7",
        committedAt: "2026-09-04T10:49:12+09:00",
      },
    })
    expect(args).toEqual([
      "--define",
      "SENPI_BUILD_EPOCH=1788486552",
      "--define",
      'SENPI_BUILD_SHA7="7fd18df"',
      ...versionDefine,
    ])
  })

  test("#given gitHead without a committedAt #when compile defines are resolved #then no epoch is invented", () => {
    const args = binaryBuilder.compileDefinesForOmoBinary({
      senpiPackage: {
        name: "@code-yeongyu/senpi",
        version: "2026.9.17",
        gitHead: "7fd18dfeec7a7db89a983b2c3cb90835b8c3c5f7",
      },
    })
    expect(args).toEqual(versionDefine)
  })

  test("#given the currently pinned senpi package without gitHead #when compile defines are resolved #then only its version is emitted", () => {
    const pkg = JSON.parse(readFileSync(join(repoRoot, "node_modules/@code-yeongyu/senpi/package.json"), "utf8")) as {
      gitHead?: unknown
      version: string
    }
    expect(pkg.gitHead).toBeUndefined()
    expect(binaryBuilder.compileDefinesForOmoBinary({ senpiPackage: pkg })).toEqual([
      "--define",
      `SENPI_ENGINE_VERSION=${JSON.stringify(pkg.version)}`,
    ])
  })

  test("#given buildInfo define args #when bun compiles a probe #then the binary reports scheme epoch", () => {
    const root = makeTempDir("omo-define-probe-")
    const entry = join(root, "probe.ts")
    const outfile = join(root, process.platform === "win32" ? "probe.exe" : "probe")
    writeFileSync(
      entry,
      [
        "declare const SENPI_BUILD_EPOCH: number | undefined",
        "declare const SENPI_BUILD_SHA7: string | undefined",
        'const epoch = typeof SENPI_BUILD_EPOCH === "number" ? SENPI_BUILD_EPOCH : 0',
        'const sha7 = typeof SENPI_BUILD_SHA7 === "string" ? SENPI_BUILD_SHA7 : ""',
        'const scheme = epoch > 0 ? "epoch" : "nodef"',
        "console.log(JSON.stringify({ epoch, sha7, scheme }))",
        "",
      ].join("\n"),
      "utf8",
    )
    const args = binaryBuilder.compileDefinesForOmoBinary({ buildInfo, senpiPackage })
    const built = spawnSync("bun", ["build", "--compile", ...args, entry, "--outfile", outfile], { encoding: "utf8" })
    expect(built.status).toBe(0)
    const ran = spawnSync(outfile, [], { encoding: "utf8" })
    expect(JSON.parse(ran.stdout)).toEqual({ epoch: 1788486552, sha7: "7fd18df", scheme: "epoch" })
    removeTreeSync(root)
  }, 60_000)

  test("#given only a version define #when bun compiles a probe #then the binary reports scheme nodef", () => {
    const root = makeTempDir("omo-nodef-probe-")
    const entry = join(root, "probe.ts")
    const outfile = join(root, process.platform === "win32" ? "probe.exe" : "probe")
    writeFileSync(
      entry,
      [
        "declare const SENPI_BUILD_EPOCH: number | undefined",
        "declare const SENPI_BUILD_SHA7: string | undefined",
        'const epoch = typeof SENPI_BUILD_EPOCH === "number" ? SENPI_BUILD_EPOCH : 0',
        'const sha7 = typeof SENPI_BUILD_SHA7 === "string" ? SENPI_BUILD_SHA7 : ""',
        'const scheme = epoch > 0 ? "epoch" : "nodef"',
        "console.log(JSON.stringify({ epoch, sha7, scheme }))",
        "",
      ].join("\n"),
      "utf8",
    )
    const args = binaryBuilder.compileDefinesForOmoBinary({
      senpiPackage: { name: "@code-yeongyu/senpi", version: "2026.9.17" },
    })
    expect(args).toEqual(versionDefine)
    const built = spawnSync("bun", ["build", "--compile", ...args, entry, "--outfile", outfile], { encoding: "utf8" })
    expect(built.status).toBe(0)
    const ran = spawnSync(outfile, [], { encoding: "utf8" })
    expect(JSON.parse(ran.stdout)).toEqual({ epoch: 0, sha7: "", scheme: "nodef" })
    removeTreeSync(root)
  }, 60_000)
})
