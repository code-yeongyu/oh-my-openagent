import { describe, expect, test } from "bun:test"
import { spawnSync } from "node:child_process"
import { mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { z } from "zod"
import { RELEASE_BINARY_TARGETS, collectStagedFiles, resolveExpectedSidecarRelPaths } from "./build-omo-binary"
import { engineSidecarSources } from "./engine-sidecar-sources"
import { runBlock } from "./release-workflow-test-steps"
import { POSIX_WORKFLOW_ONLY } from "./fixtures/workflow-shell"

const repoRoot = join(import.meta.dir, "..")
const packageSchema = z.object({
  name: z.string(),
  os: z.array(z.string()),
  cpu: z.array(z.string()),
  files: z.array(z.string()),
})

describe("compiled eval target manifests", () => {
  test("ships the same derived codemode sidecars for all twelve platform package manifests", () => {
    // Given: discover the platform packages independently of the release target list.
    const manifests = readdirSync(join(repoRoot, "packages"))
      .filter((name) => name.startsWith("oh-my-opencode-"))
      .map((name) =>
        packageSchema.parse(JSON.parse(readFileSync(join(repoRoot, "packages", name, "package.json"), "utf8"))),
      )
    const codemodeRoot = "node_modules/@code-yeongyu/senpi-codemode"
    const expected = new Set<string>()
    for (const source of engineSidecarSources().filter((entry) => entry.to.startsWith(codemodeRoot))) {
      // Directory sources own the package contents; explicit wasm entries overlap them.
      const files = source.to.endsWith(".wasm") ? [""] : collectStagedFiles(source.from)
      for (const file of files.filter((path) => !path.endsWith(".map"))) {
        const path = file === "" ? source.to : `${source.to}/${file}`
        expected.add(path)
      }
    }
    // The build adds one file to the package's own: the bundled entry (omo#17921).
    expected.add(`${codemodeRoot}/dist/index.js`)

    // When: resolve the binary manifest corresponding to each package.
    const targets = manifests.map((manifest) => {
      const slug = manifest.name.slice("oh-my-opencode-".length)
      const target = RELEASE_BINARY_TARGETS.find((entry) => entry.target === slug)
      if (target === undefined) throw new Error(`no binary target for ${manifest.name}`)
      const files = resolveExpectedSidecarRelPaths(target).filter((path) => path.startsWith(codemodeRoot))
      return { manifest, target, files }
    })

    // Then: cross-platform variants preserve every common sidecar.
    expect(targets).toHaveLength(12)
    expect(new Set(targets.map(({ target }) => target.target))).toEqual(
      new Set(RELEASE_BINARY_TARGETS.map((target) => target.target)),
    )
    expect(expected.size).toBeGreaterThan(0)
    for (const { manifest, target, files } of targets) {
      expect(manifest.os).toEqual([target.os === "windows" ? "win32" : target.os])
      expect(manifest.cpu).toEqual([target.target.includes("arm64") ? "arm64" : "x64"])
      expect(manifest.files).toContain("bin")
      expect(files, target.target).toEqual([...expected].sort())
    }
  })

  test("dispatches eval to every executable release leg including musl containers", () => {
    // Given
    const workflow = readFileSync(join(repoRoot, ".github/workflows/publish-platform.yml"), "utf8")
    const native = workflow.slice(workflow.indexOf('case "$TARGET" in'), workflow.indexOf("  publish:"))
    const arm64 = workflow.slice(workflow.indexOf("  smoke-linux-arm64:"))
    // When / Then: these are executable command contracts, not prose snapshots.
    // darwin-arm64 runs signed, on a Mac, in darwin-smoke (#16569).
    const darwinSmoke = workflow.slice(workflow.indexOf("  darwin-smoke:"), workflow.indexOf("  publish:"))
    expect(darwinSmoke).toMatch(
      /BIN=\.omo\/release-binaries\/omo-darwin-arm64\n[\s\S]*omo-native-eval-smoke\.mjs --binary "\$BIN"/,
    )
    for (const pattern of [
      /linux-x64\|linux-x64-baseline\)([\s\S]*?);;/,
      /windows-x64\|windows-x64-baseline\)([\s\S]*?);;/,
    ]) {
      expect(native.match(pattern)?.[1]).toContain('bun script/qa/omo-native-eval-smoke.mjs "$BIN"')
    }
    const musl = workflow.slice(
      workflow.indexOf("          musl_smoke()"),
      workflow.indexOf("          verify_checksum"),
    )
    expect(musl).toContain("node script/qa/omo-native-eval-smoke.mjs ${BIN}")
    expect(arm64).toContain("bun script/qa/omo-native-eval-smoke.mjs .omo/release-binaries/omo-linux-arm64")
    expect(arm64).toContain("node script/qa/omo-native-eval-smoke.mjs .omo/release-binaries/omo-linux-arm64-musl")
  })

  test("provisions the eval driver prerequisites inside each Alpine musl leg's own container", () => {
    // Given: shell continuations joined so one docker invocation is one line.
    const workflow = readFileSync(join(repoRoot, ".github/workflows/publish-platform.yml"), "utf8").replace(
      /\\\n\s*/g,
      " ",
    )
    const native = workflow.slice(workflow.indexOf('case "$TARGET" in'), workflow.indexOf("  publish:"))
    const muslSmoke = workflow.slice(
      workflow.indexOf("          musl_smoke()"),
      workflow.indexOf("          verify_checksum"),
    )
    const arm64 = workflow.slice(workflow.indexOf("  smoke-linux-arm64:"))
    const arm64Musl = arm64.slice(arm64.indexOf("      - name: Smoke linux-arm64 binaries"))
    // An x64 musl leg reaches its container through the case branch that names it.
    const x64MuslSmoke = (leg: string) => {
      const branch = [...native.matchAll(/^\s+([a-z0-9|-]+)\)\n([\s\S]*?);;/gm)].find((match) =>
        match[1]?.split("|").includes(leg),
      )
      expect(branch?.[2], `${leg} case branch`).toContain("musl_smoke")
      return muslSmoke
    }
    const legs = [
      { leg: "linux-x64-musl", body: x64MuslSmoke("linux-x64-musl"), binary: "${BIN}" },
      { leg: "linux-x64-musl-baseline", body: x64MuslSmoke("linux-x64-musl-baseline"), binary: "${BIN}" },
      { leg: "linux-arm64-musl", body: arm64Musl, binary: ".omo/release-binaries/omo-linux-arm64-musl" },
    ]

    for (const { leg, body, binary } of legs) {
      // When: find the container command that runs this leg's eval driver.
      const command = body
        .split("\n")
        .find((line) => line.includes(`node script/qa/omo-native-eval-smoke.mjs ${binary}`))
      const packages =
        command
          ?.match(/apk add --no-cache ([^&>"]+)/)?.[1]
          ?.trim()
          .split(/\s+/) ?? []

      // Then: the driver's own runtime and process tools exist in that leg's container.
      expect(command, leg).toContain("alpine:")
      for (const prerequisite of ["libstdc++", "python3", "nodejs", "procps"]) {
        expect(packages, `${leg} provisions ${prerequisite}`).toContain(prerequisite)
      }
    }
  })

  test.skipIf(POSIX_WORKFLOW_ONLY)("smoke-linux-arm64 runs both binaries without a release-asset skip", () => {
    const workflow = readFileSync(join(repoRoot, ".github/workflows/publish-platform.yml"), "utf8")
    const arm64 = workflow.slice(workflow.indexOf("  smoke-linux-arm64:"))
    const step = runBlock(arm64, "      - name: Smoke linux-arm64 binaries\n", "      - name: Write job summary\n")
    const root = mkdtempSync(join(tmpdir(), "smoke-linux-arm64-"))
    try {
      mkdirSync(join(root, ".omo", "release-binaries"), { recursive: true })
      mkdirSync(join(root, "packages", "omo-native"), { recursive: true })
      writeFileSync(
        join(root, "packages", "omo-native", "package.json"),
        JSON.stringify({ dependencies: { "@code-yeongyu/senpi": "9.9.9" } }),
      )
      const result = spawnSync("bash", ["-e", "-c", step], {
        cwd: root,
        env: { ...process.env, OMO_AI_VERSION: "9.9.9", GLIBC_EXISTS: "true", MUSL_EXISTS: "true" },
        encoding: "utf8",
      })
      expect(result.status).not.toBe(0)
    } finally {
      rmSync(root, { recursive: true, force: true })
    }
  })
})
