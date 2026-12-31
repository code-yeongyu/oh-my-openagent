import { afterEach, beforeEach, describe, expect, test } from "bun:test"
import { spawnSync } from "node:child_process"
import { createHash } from "node:crypto"
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { dirname, join } from "node:path"
import { provisionBundledShell, type EmbeddedFile } from "../packages/omo-native/compile-runtime"
import {
  buildRuntimeManifest,
  collectStagedFiles,
  RELEASE_BINARY_TARGETS,
  resolveExpectedSidecarRelPaths,
} from "./build-omo-binary"
import {
  bundledShellRelPaths,
  bundledShellSidecarSources,
  stageBundledShell,
  type BundledShellInputs,
} from "./bundled-shell-sidecar"

const HOSTS = { "windows-x64": "win32-x64", "windows-x64-baseline": "win32-x64", "windows-arm64": "win32-arm64" }
const FILES = {
  "bash.exe": "MZ bash ".repeat(4096),
  "sh.exe": "MZ sh",
  "tools/timeout.exe": "MZ timeout",
  "manifest.json": "{}\n",
  LICENSE: "MIT\n",
  "THIRD-PARTY-NOTICES.txt": "notices\n",
}
const sha256 = (text: string) => createHash("sha256").update(text).digest("hex")

function fixture(version = "1.0.0") {
  const files = Object.fromEntries(
    Object.entries(FILES).map(([name, text]) => [name, { sha256: sha256(text), size: text.length }]),
  )
  return {
    version,
    targets: Object.fromEntries(Object.entries(HOSTS).map(([target, host]) => [target, { host, files }])),
  }
}

const noCommand: BundledShellInputs["runCommand"] = (command) => {
  throw new Error(`an installed package must not run ${command}`)
}

let root = ""
beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "omo-shell-sidecar-"))
})
afterEach(() => {
  rmSync(root, { recursive: true, force: true })
})

function writePackage(directory: string, files: Readonly<Record<string, string>> = FILES): string {
  for (const [name, text] of Object.entries(files)) {
    mkdirSync(dirname(join(directory, name)), { recursive: true })
    writeFileSync(join(directory, name), text)
  }
  return directory
}

function inputs(overrides: Partial<BundledShellInputs> = {}): BundledShellInputs {
  return {
    senpiManifest: {
      optionalDependencies: {
        "@code-yeongyu/senpi-shell-win32-arm64": "1.0.0",
        "@code-yeongyu/senpi-shell-win32-x64": "1.0.0",
      },
    },
    fixture: fixture(),
    resolvePackageDir: () => writePackage(join(root, "installed")),
    runCommand: noCommand,
    ...overrides,
  }
}

const stagedPaths = (host: string) =>
  ["LICENSE", "THIRD-PARTY-NOTICES.txt", "bash.exe.zst", "manifest.json", "sh.exe", "tools/timeout.exe"].map(
    (name) => `native/shell/${host}/${name}`,
  )

describe("bundled shell sidecar", () => {
  test("every target's payload lists the six shell files on Windows and none elsewhere", () => {
    const listed = Object.fromEntries(
      RELEASE_BINARY_TARGETS.map((target) => [
        target.target,
        resolveExpectedSidecarRelPaths(target, inputs()).filter((relPath) => relPath.startsWith("native/shell/")),
      ]),
    )

    expect(listed).toEqual({
      ...Object.fromEntries(RELEASE_BINARY_TARGETS.map(({ target }) => [target, []])),
      ...Object.fromEntries(Object.entries(HOSTS).map(([target, host]) => [target, stagedPaths(host)])),
    })
  })

  // Only a Windows build reads the fixture, and that runs after a merge: a pin that forgot it stopped the release (#18321).
  test.each(Object.keys(HOSTS))(
    "the committed fixture names the shell the pinned senpi depends on for %s",
    (target) => {
      expect(bundledShellRelPaths(target)).toHaveLength(6)
    },
  )

  test("neither a shell dependency nor a fixture leaves every target's payload unchanged", () => {
    const before = inputs({ senpiManifest: { version: "2026.12.22-5" }, fixture: undefined })

    for (const { target } of RELEASE_BINARY_TARGETS) {
      expect(bundledShellSidecarSources(target, join(root, "pack"), before)).toEqual([])
      expect(stageBundledShell(target, join(root, "stage"), before)).toEqual([])
    }
  })

  test("the staged files unpack to the package's own files, with only bash.exe compressed", async () => {
    const stage = join(root, "omo-runtime")
    expect([...stageBundledShell("windows-arm64", stage, inputs())].sort()).toEqual(stagedPaths("win32-arm64"))
    expect(collectStagedFiles(stage)).toEqual(stagedPaths("win32-arm64"))

    const manifest = await buildRuntimeManifest(stage, { omoAiVersion: "1.0.0", enginePin: "1.0.0" })
    const zst = readFileSync(join(stage, "native/shell/win32-arm64/bash.exe.zst"))
    expect(manifest.entries.filter((entry) => entry.stored !== undefined)).toEqual([
      {
        relPath: "native/shell/win32-arm64/bash.exe",
        sha256: sha256(FILES["bash.exe"]),
        size: FILES["bash.exe"].length,
        // Windows has no POSIX mode bits: Node reports a writable file as 0o666 there.
        mode: process.platform === "win32" ? 0o666 : 0o755,
        stored: {
          relPath: "native/shell/win32-arm64/bash.exe.zst",
          sha256: createHash("sha256").update(zst).digest("hex"),
          size: zst.byteLength,
          encoding: "zstd",
        },
      },
    ])

    const embedded = collectStagedFiles(stage).map((relPath): EmbeddedFile =>
      Object.assign(new Blob([readFileSync(join(stage, relPath))]), { name: `omo-runtime/${relPath}` }),
    )
    const runtime = join(root, "runtime")
    await provisionBundledShell({ ...manifest, entries: [...manifest.entries] }, embedded, runtime)
    for (const [name, text] of Object.entries(FILES)) {
      expect(readFileSync(join(runtime, "native/shell/win32-arm64", name), "utf8")).toBe(text)
    }
  })

  test("a package that is not installed is packed from the registry at the promised version", () => {
    const archive = join(root, "archive")
    writePackage(join(archive, "package"))
    const packed: string[] = []
    const run: BundledShellInputs["runCommand"] = (command, args, cwd) => {
      const real = command === "npm" ? ["czf", join(cwd, "shell.tgz"), "-C", archive, "package"] : [...args]
      if (command === "npm") packed.push(args.join(" "))
      expect(spawnSync("tar", real, { cwd }).status).toBe(0)
    }

    const staged = stageBundledShell(
      "windows-x64-baseline",
      join(root, "stage"),
      inputs({ resolvePackageDir: () => undefined, runCommand: run }),
    )

    expect([...staged].sort()).toEqual(stagedPaths("win32-x64"))
    expect(packed).toEqual(["pack @code-yeongyu/senpi-shell-win32-x64@1.0.0"])
  })

  for (const name of ["bash.exe", "manifest.json", "LICENSE", "THIRD-PARTY-NOTICES.txt"] as const) {
    test(`a ${name} that differs from the fixture is refused naming both digests`, () => {
      const other = FILES[name].replace(/^./, "#")
      const tampered = inputs({
        resolvePackageDir: () => writePackage(join(root, "installed"), { ...FILES, [name]: other }),
      })

      const stage = () => stageBundledShell("windows-x64", join(root, "stage"), tampered)

      expect(stage).toThrow(sha256(other))
      expect(stage).toThrow(sha256(FILES[name]))
    })
  }

  test("a package without its notices is refused", () => {
    const { "THIRD-PARTY-NOTICES.txt": _notices, ...incomplete } = FILES
    const missing = inputs({ resolvePackageDir: () => writePackage(join(root, "installed"), incomplete) })

    expect(() => stageBundledShell("windows-x64", join(root, "stage"), missing)).toThrow("THIRD-PARTY-NOTICES.txt")
  })

  for (const [problem, overrides, message] of [
    ["names another version", { fixture: fixture("1.0.1") }, /1\.0\.1.*1\.0\.0/],
    [
      "is present although senpi names no shell package",
      { senpiManifest: { version: "2026.12.22-5" } },
      /1\.0\.0.*no version of it/,
    ],
    ["is missing", { fixture: undefined }, /release-binary-shell-fixture\.json is missing/],
    [
      "covers an architecture senpi does not depend on",
      { senpiManifest: { optionalDependencies: { "@code-yeongyu/senpi-shell-win32-arm64": "1.0.0" } } },
      /senpi-shell-win32-x64/,
    ],
  ] as const) {
    test(`a fixture that ${problem} fails both the payload list and the build`, () => {
      const target = RELEASE_BINARY_TARGETS.find((entry) => entry.target === "windows-x64")
      if (target === undefined) throw new Error("windows-x64 is not a release target")

      expect(() => resolveExpectedSidecarRelPaths(target, inputs(overrides))).toThrow(message)
      expect(() => stageBundledShell("windows-x64", join(root, "stage"), inputs(overrides))).toThrow(message)
    })
  }

  test("a fixture that maps a target to another architecture is refused", () => {
    const swapped = fixture()
    const arm = swapped.targets["windows-arm64"]
    if (arm === undefined) throw new Error("the fixture has no windows-arm64 target")
    const wrong = { ...swapped, targets: { ...swapped.targets, "windows-arm64": { ...arm, host: "win32-x64" } } }

    expect(() => stageBundledShell("windows-arm64", join(root, "stage"), inputs({ fixture: wrong }))).toThrow()
  })
})
