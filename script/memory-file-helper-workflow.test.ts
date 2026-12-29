/// <reference types="bun-types" />

// Release contract (omo#16293): the memory file helper is built for every host that has a desktop engine, travels in
// the desktop-engine artifact, is signed on macOS, and is staged into the compiled payload.

import { describe, expect, test } from "bun:test"
import { spawnSync } from "node:child_process"
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { dirname, join } from "node:path"

import { DESKTOP_ENGINE_TARGETS, memoryFileHelperTarget } from "./release-desktop-engine-target"
import { runBlock, sliceWorkflowSection } from "./release-workflow-test-steps"

const read = (path: string): string => readFileSync(new URL(path, import.meta.url), "utf8").replace(/\r\n/g, "\n")
const workflow = read("../.github/workflows/publish-platform.yml")
const engine = sliceWorkflowSection(workflow, "  desktop-engine:\n", "  build:\n")
const platformBuild = sliceWorkflowSection(workflow, "  build:\n", "  publish:\n")
const buildMarker = "      - name: Build memory file helper\n"
const afterBuildMarker = "      - name: Build engine trust helper\n"
const stageMarker = "      - name: Stage memory file helper for compiled payload\n"
const afterStageMarker = "      - name: Resolve git job helper availability\n"
const posixBashTest = test.skipIf(process.platform === "win32" || spawnSync("bash", ["-c", "exit 0"]).status !== 0)

function inScratch<T>(body: (root: string) => T): T {
  const root = mkdtempSync(join(tmpdir(), "omo-memory-file-helper-"))
  try {
    return body(root)
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
}

describe("memory file helper release", () => {
  test("every target with a desktop engine has the helper, and no other", () => {
    for (const { target, available, host } of DESKTOP_ENGINE_TARGETS) {
      const helper = memoryFileHelperTarget(target)
      expect({ available: helper.available, host: helper.host }, target).toEqual({ available, host })
    }
  })

  posixBashTest.each([
    ["linux-arm64", "aarch64-unknown-linux-gnu", ""],
    ["win32-x64", "x86_64-pc-windows-msvc", ".exe"],
  ])("builds %s and refuses bytes whose selftest does not pass", (host, rustTarget, exe) => {
    const run = runBlock(engine, buildMarker, afterBuildMarker)
    const attempt = (selftestStatus: number) =>
      inScratch((root) => {
        const bin = join(root, "bin")
        mkdirSync(bin)
        const built = join(root, "built")
        writeFileSync(built, `#!/bin/bash\n[[ "$1" == selftest ]] && exit ${selftestStatus}\nexit 3\n`)
        chmodSync(built, 0o755)
        writeFileSync(
          join(bin, "cargo"),
          `#!/bin/bash\nmkdir -p "target/$RUST_TARGET/release"\ncp "${built}" "target/$RUST_TARGET/release/omo-memory-file-helper${exe}"\n`,
        )
        chmodSync(join(bin, "cargo"), 0o755)
        const env = { ...process.env, PATH: `${bin}:${process.env.PATH ?? ""}`, HOST: host, RUST_TARGET: rustTarget }
        const { status } = spawnSync("bash", ["-e", "-c", run], { cwd: root, env, encoding: "utf8" })
        const asset = join(root, ".omo", "desktop-engine-assets", `memory-file-helper-${host}`)
        return { status, staged: existsSync(join(asset, `omo-memory-file-helper${exe}`)) }
      })

    expect(attempt(0)).toEqual({ status: 0, staged: true })
    expect(attempt(1).status).not.toBe(0)
  })

  test("the artifact carries it, and macOS packs, signs and verifies it", () => {
    expect(engine).toContain(".omo/desktop-engine-assets/memory-file-helper-*/omo-memory-file-helper*\n")
    const darwin = sliceWorkflowSection(workflow, "  desktop-engine-darwin:\n", "  sign-desktop-engine-darwin:\n")
    const signed = workflow.slice(workflow.indexOf("  sign-desktop-engine-darwin:\n"))
    const both =
      "memory-file-helper-darwin-arm64/omo-memory-file-helper memory-file-helper-darwin-x64/omo-memory-file-helper"

    expect(darwin).toContain("memory-file-helper-darwin-arm64 memory-file-helper-darwin-x64\n")
    expect(
      runBlock(
        signed,
        "      - name: Sign helpers and sign and notarize engines\n",
        "      - name: Verify engine signatures",
      ),
    ).toContain(`--identifier ai.sisyphuslabs.omo-memory-file-helper \\\n  ${both}`)
    expect(signed).toContain('"${verify[@]}" --identifier ai.sisyphuslabs.omo-memory-file-helper ')
  })

  posixBashTest(
    "copies the downloaded helper to its Rust output path, and fails when it is absent",
    () => {
      const run = runBlock(platformBuild, stageMarker, afterStageMarker)
      const script = join(import.meta.dir, "release-desktop-engine-target.ts")
      const helper = memoryFileHelperTarget("darwin-x64-baseline")
      if (helper.asset === null || helper.source === null) throw new Error("available target expected")
      const { asset, source } = helper
      inScratch((root) => {
        const env = { ...process.env, PLATFORM: "darwin-x64-baseline" }
        const stage = () =>
          spawnSync("bash", ["-e", "-c", run.replace("script/release-desktop-engine-target.ts", script)], {
            cwd: root,
            env,
            encoding: "utf8",
          })

        expect(stage().status).not.toBe(0)
        expect(existsSync(join(root, source))).toBe(false)

        const downloaded = join(root, ".omo", "desktop-engine-assets", asset)
        mkdirSync(dirname(downloaded), { recursive: true })
        writeFileSync(downloaded, "release helper")
        const staged = stage()
        expect(staged.status, staged.stderr).toBe(0)
        expect(readFileSync(join(root, source), "utf8")).toBe("release helper")
      })
    },
    60_000,
  )
})
