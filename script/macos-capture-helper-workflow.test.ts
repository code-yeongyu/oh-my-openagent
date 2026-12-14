/// <reference types="bun-types" />

import { afterEach, describe, expect, test } from "bun:test"
import { removeTempRoot } from "./remove-temp-root.ts"
import { spawnSync } from "node:child_process"
import { chmodSync, copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { POSIX_WORKFLOW_ONLY } from "./fixtures/workflow-shell"

import { runBlock, sliceWorkflowSection } from "./release-workflow-test-steps"

// The capture helper is embedded into the engine by include_bytes! (build.rs), so it is compiled keyless on InstaBox
// macOS (darwin-helpers), signed with rcodesign on hosted Ubuntu (sign-capture-helpers), and only then embedded by
// desktop-engine-darwin (#16569).
const workflow = readFileSync(new URL("../.github/workflows/publish-platform.yml", import.meta.url), "utf8").replace(
  /\r\n/g,
  "\n",
)
const helpers = sliceWorkflowSection(workflow, "  darwin-helpers:\n", "  sign-capture-helpers:\n")
const signHelpers = sliceWorkflowSection(workflow, "  sign-capture-helpers:\n", "  sign-keychain-helper:\n")
const darwinEngine = sliceWorkflowSection(workflow, "  desktop-engine-darwin:\n", "  sign-desktop-engine-darwin:\n")
const signEngine = sliceWorkflowSection(workflow, "  sign-desktop-engine-darwin:\n", "  operator-darwin:\n")
const compileMarker = "      - name: Build Darwin capture helpers\n"
const signMarker = "      - name: Sign capture helpers\n"
const verifyMarker = "      - name: Verify capture helper signatures\n"
const engineMarker = "      - name: Build Darwin desktop engines and engine trust helpers\n"
const material = ["CSC_LINK", "CSC_KEY_PASSWORD", "APPLE_API_KEY", "APPLE_API_KEY_ID", "APPLE_API_ISSUER"] as const

const tempRoots: string[] = []
// A timed-out or aborted test never reaches its finally block, and each creator writes setup after
// the mkdtemp, so every root is registered the moment it exists and removed here on every path (#9766, #11564).
afterEach(() => {
  for (const root of tempRoots.splice(0)) removeTempRoot(root)
})

const trackedMkdtemp = (prefix: string) => {
  const root = mkdtempSync(join(tmpdir(), prefix))
  tempRoots.push(root)
  return root
}

describe("embedded macOS capture helper release workflow", () => {
  test("compiles both Darwin architectures with the development helper flags, keyless", () => {
    const run = runBlock(helpers, compileMarker, "      - name: Build universal keychain helper\n")

    expect(helpers).toContain("    runs-on: instabox-macos\n")
    expect(helpers).not.toMatch(/secrets\./)
    expect(run).toContain("for pair in darwin-arm64:arm64 darwin-x64:x86_64; do")
    expect(run).toContain('/usr/bin/clang -arch "$arch"')
    for (const flag of [
      "-x objective-c",
      "-std=c11",
      "-fobjc-arc",
      "-O2",
      "-Wall",
      "-mmacosx-version-min=13.0",
      "-framework AppKit",
      "-framework ScreenCaptureKit",
      "-framework CoreVideo",
    ]) {
      expect(run).toContain(flag)
    }
    expect(run).toContain("crates/senpi-desktop-backend-macos/native/senpi-desktop-capture-helper.m")
    expect(run).toContain('-o ".omo/darwin-helpers/capture-helper-${host}/senpi-desktop-capture-helper"')
  })

  test("signs the helpers under the engine identity before desktop-engine-darwin embeds them", () => {
    const step = sliceWorkflowSection(signHelpers, signMarker, verifyMarker)
    const run = runBlock(signHelpers, signMarker, verifyMarker)

    expect(signHelpers).toContain("    runs-on: ubuntu-24.04\n")
    for (const name of material) expect(step).toContain(`${name}: \${{ secrets.${name} }}`)
    expect(step).toContain("MACOS_SIGNING_REQUIRED: ${{ vars.MACOS_SIGNING_REQUIRED }}")
    expect(run).toContain("set -euo pipefail")
    expect(run).toMatch(
      /rcodesign-sign-and-notarize\.sh --sign-only \\\n\s*--identifier ai\.sisyphuslabs\.senpi-desktop-engine \\\n/,
    )
    expect(darwinEngine).toContain("    needs: sign-capture-helpers\n")
    expect(darwinEngine).toContain("EXPECTED: ${{ needs.sign-capture-helpers.outputs.sha256 }}")
    const build = runBlock(darwinEngine, engineMarker, "      - name: Smoke the engines and engine trust helpers\n")
    expect(build).toContain(
      'SENPI_DESKTOP_CAPTURE_HELPER_SIGNED="${RUNNER_TEMP}/capture-helpers/capture-helper-${host}"',
    )
    expect(build).toContain('cargo build --release -p senpi-desktop-engine --locked --target "$target"')
  })

  test("signs the dev helper, the release helper and the engine with one identifier", () => {
    const buildScript = readFileSync(new URL("../crates/senpi-desktop-backend-macos/build.rs", import.meta.url), "utf8")
    const devIdentifier = buildScript.match(/\.arg\("--identifier"\)\s*\.arg\("([^"]+)"\)/)?.[1]
    const helperIdentifier = runBlock(signHelpers, signMarker, verifyMarker).match(/--identifier (\S+) \\\n/)?.[1]
    const engineIdentifier = signEngine.match(/--identifier (\S+) \\\n\s*senpi-desktop-engine-darwin-arm64/)?.[1]

    expect(devIdentifier).toBeDefined()
    expect(helperIdentifier).toBe(devIdentifier)
    expect(engineIdentifier).toBe(devIdentifier)
  })

  for (const missing of material) {
    test.skipIf(POSIX_WORKFLOW_ONLY)(
      `refuses helper signing when signing is required and ${missing} is missing`,
      () => {
        const root = trackedMkdtemp("omo-helper-signing-")
        mkdirSync(join(root, ".github", "scripts"), { recursive: true })
        copyFileSync(
          new URL("../.github/scripts/rcodesign-sign-and-notarize.sh", import.meta.url),
          join(root, ".github", "scripts", "rcodesign-sign-and-notarize.sh"),
        )
        const binaries = ["darwin-arm64", "darwin-x64"].map((host) => {
          const dir = join(root, ".omo", "helpers", `capture-helper-${host}`)
          mkdirSync(dir, { recursive: true })
          writeFileSync(join(dir, "senpi-desktop-capture-helper"), "unsigned helper")
          return join(dir, "senpi-desktop-capture-helper")
        })
        const bin = join(root, "bin")
        mkdirSync(bin)
        const calls = join(root, "rcodesign-calls")
        writeFileSync(join(bin, "rcodesign"), `#!/bin/bash\necho "$*" >> "${calls}"\n`)
        chmodSync(join(bin, "rcodesign"), 0o755)
        const env: NodeJS.ProcessEnv = {
          ...process.env,
          PATH: `${bin}:${process.env.PATH ?? ""}`,
          MACOS_SIGNING_REQUIRED: "true",
        }
        for (const name of material) env[name] = "synthetic"
        delete env[missing]

        const result = spawnSync("bash", ["-e", "-c", runBlock(signHelpers, signMarker, verifyMarker)], {
          cwd: root,
          env,
          encoding: "utf8",
        })

        expect(result.status, result.stderr).toBe(1)
        expect(result.stderr).toContain(`signing material is missing: ${missing}`)
        expect(existsSync(calls)).toBe(false)
        for (const binary of binaries) expect(readFileSync(binary, "utf8")).toBe("unsigned helper")
      },
    )
  }
})
