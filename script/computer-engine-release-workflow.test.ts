/// <reference types="bun-types" />

// Release contract of omo-computer-engine: its Mac build is keyless, the hosted Ubuntu job signs and notarizes the
// engine and both helpers, and the darwin builds embed exactly those bytes. The blocks below run as the workflow has
// them, with rcodesign as a stub; no key and no network is used.

import { afterEach, beforeEach, expect, test } from "bun:test"
import { spawnSync } from "node:child_process"
import { createHash } from "node:crypto"
import { chmodSync, copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"

import { computerEngineFiles } from "../packages/omo-computer-engine/src/layout"
import { computerEngineArchive, parseComputerEnginePins } from "../packages/omo-computer-engine/src/release-archive"
import { executableHeader } from "../packages/omo-computer-engine/test/executable-header"
import { POSIX_WORKFLOW_ONLY } from "./fixtures/workflow-shell"
import { runBlock, sliceWorkflowSection } from "./release-workflow-test-steps"
import { removeTempRoot } from "./remove-temp-root"

const repo = join(import.meta.dir, "..")
const workflow = readFileSync(join(repo, ".github/workflows/publish-platform.yml"), "utf8").replace(/\r\n/g, "\n")
const publish = readFileSync(join(repo, ".github/workflows/publish.yml"), "utf8").replace(/\r\n/g, "\n")
const signJob = sliceWorkflowSection(workflow, "  sign-desktop-engine-darwin:\n", "  operator-darwin:\n")
const buildJob = sliceWorkflowSection(workflow, "  desktop-engine-darwin:\n", "  sign-desktop-engine-darwin:\n")
const binaryJob = sliceWorkflowSection(workflow, "  build:\n", "  publish:\n")

const step = (name: string) => `      - name: ${name}\n`
const BUILD = step("Build Darwin computer engines and their helpers")
const PACK = step("Pack unsigned engines")
const UPLOAD_UNSIGNED = step("Upload unsigned engines")
const SIGN = step("Sign and notarize computer engines and their helpers")
const VERIFY = step("Verify computer engine signatures and notarization")
const PER_HOST = step("Stage per-host artifacts")
const UPLOAD = step("Upload desktop-engine-darwin-arm64")
const ADOPT = step("Stage computer engine for compiled payload")
const AFTER_ADOPT = step("Download keychain helper")

const PIN = step("Name the computer engine archives in the omo-ai payload")
const VERIFY_PAYLOAD = step("Verify omo-ai payload")

const MATERIAL = ["CSC_LINK", "CSC_KEY_PASSWORD", "APPLE_API_KEY", "APPLE_API_KEY_ID", "APPLE_API_ISSUER"] as const
const HOSTS = ["darwin-arm64", "darwin-x64"] as const
const IDENTIFIER = "ai.sisyphuslabs.omo-computer-engine"
const SHIPPED = HOSTS.flatMap((host) => computerEngineFiles(host).map((file) => `computer-engine-${host}/${file}`))

let root = ""
let env: NodeJS.ProcessEnv = {}
beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "omo-computer-workflow-"))
  mkdirSync(join(root, "bin"))
  env = {
    ...process.env,
    PATH: `${join(root, "bin")}:${process.env.PATH ?? ""}`,
    GITHUB_WORKSPACE: root,
    RUNNER_TEMP: root,
    GITHUB_OUTPUT: join(root, "output"),
  }
  for (const name of [...MATERIAL, "MACOS_SIGNING_REQUIRED"]) delete env[name]
})
afterEach(() => removeTempRoot(root))

function stub(name: string, body: string): string {
  const calls = join(root, `${name}-calls`)
  writeFileSync(join(root, "bin", name), `#!/bin/bash\necho "$*" >> "${calls}"\n${body}\n`)
  chmodSync(join(root, "bin", name), 0o755)
  return calls
}

const shell = (script: string) => spawnSync("bash", ["-e", "-c", script], { cwd: root, env, encoding: "utf8" })

/** The assets as the unsigned tarball of the Mac holds them, beside the previous engine. */
function unsignedAssets(): string {
  const assets = join(root, ".omo/desktop-engine-assets")
  for (const host of HOSTS) {
    for (const [dir, files] of [
      [`computer-engine-${host}`, computerEngineFiles(host)],
      [`engine-trust-helper-${host}`, ["omo-engine-trust-helper"]],
      [`memory-file-helper-${host}`, ["omo-memory-file-helper"]],
      [".", [`senpi-desktop-engine-${host}`]],
    ] as const) {
      mkdirSync(join(assets, dir), { recursive: true })
      for (const file of files) writeFileSync(join(assets, dir, file), executableHeader(host), { mode: 0o755 })
    }
  }
  mkdirSync(join(root, ".github/scripts"), { recursive: true })
  const script = ".github/scripts/rcodesign-sign-and-notarize.sh"
  copyFileSync(join(repo, script), join(root, script))
  return assets
}

test.skipIf(POSIX_WORKFLOW_ONLY)("the engine and both helpers are signed under one identifier for both hosts", () => {
  const assets = unsignedAssets()
  const calls = stub("rcodesign", `if [ "$1" = sign ]; then printf 'signature' >> "\${@: -1}"; fi`)

  const result = shell(runBlock(signJob, SIGN, VERIFY))

  expect(result.status, result.stderr).toBe(0)
  const signed = readFileSync(calls, "utf8")
    .split("\n")
    .filter((line) => line.startsWith("sign "))
  expect(signed.map((line) => line.split(" ").at(-1)).sort()).toEqual([...SHIPPED].sort())
  expect(signed.every((line) => line.includes(`--binary-identifier ${IDENTIFIER} `))).toBe(true)
  for (const file of SHIPPED) expect(readFileSync(join(assets, file)).toString()).toEndWith("signature")
  expect(readFileSync(join(assets, "senpi-desktop-engine-darwin-arm64")).toString()).not.toContain("signature")
})

test.skipIf(POSIX_WORKFLOW_ONLY).each([...MATERIAL])(
  "without %s nothing is signed when signing is required",
  (missing) => {
    unsignedAssets()
    const calls = stub("rcodesign", "")
    for (const name of MATERIAL) env[name] = "synthetic"
    delete env[missing]
    env.MACOS_SIGNING_REQUIRED = "true"

    const result = shell(runBlock(signJob, SIGN, VERIFY))

    expect(result.status).toBe(1)
    expect(result.stderr).toContain(missing)
    expect(existsSync(calls)).toBe(false)
  },
)

test("every shipped file is notarized, and verified as such before any upload", () => {
  expect(runBlock(signJob, SIGN, VERIFY)).not.toContain("--sign-only")
  const verify = runBlock(signJob, VERIFY, PER_HOST)
  expect(verify).toContain(`--notarized --identifier ${IDENTIFIER}`)
  expect(signJob.indexOf(VERIFY)).toBeLessThan(signJob.indexOf(UPLOAD))
  for (const name of MATERIAL) {
    expect(sliceWorkflowSection(signJob, SIGN, VERIFY)).toContain(`${name}: \${{ secrets.${name} }}`)
  }
  expect(buildJob).not.toMatch(/secrets\./)
})

test.skipIf(POSIX_WORKFLOW_ONLY)(
  "the signed bytes travel from the Mac's tarball to where each darwin binary embeds them",
  () => {
    const assets = unsignedAssets()
    stub("shasum", 'shift 2; exec sha256sum "$@"')
    const packed = shell(runBlock(buildJob, PACK, UPLOAD_UNSIGNED))
    expect(packed.status, packed.stderr).toBe(0)
    const listed = spawnSync("tar", ["-tf", join(root, "desktop-engine-darwin-unsigned.tar")], { encoding: "utf8" })
    expect(
      listed.stdout
        .split("\n")
        .filter((path) => path.includes("/omo-computer-"))
        .sort(),
    ).toEqual([...SHIPPED].sort())

    const staged = shell(runBlock(signJob, PER_HOST, UPLOAD))
    expect(staged.status, staged.stderr).toBe(0)

    // publish.yml merges the artifacts, names the archives in the npm package and uploads these same files.
    const npm = join(root, "npm")
    mkdirSync(join(npm, ".omo/computer-engine"), { recursive: true })
    mkdirSync(join(npm, "packages/omo-native/bin"), { recursive: true })
    spawnSync("ln", ["-s", join(repo, "script"), join(npm, "script")])
    for (const host of HOSTS) {
      copyFileSync(
        join(root, `.omo/out/desktop-engine-${host}`, computerEngineArchive(host)),
        join(npm, ".omo/computer-engine", computerEngineArchive(host)),
      )
    }
    const pinned = spawnSync("bash", ["-e", "-c", runBlock(publish, PIN, VERIFY_PAYLOAD)], {
      cwd: npm,
      env: { ...env, VERSION: "5.0.0" },
      encoding: "utf8",
    })
    expect(pinned.status, pinned.stderr).toBe(0)
    const pins = parseComputerEnginePins(
      readFileSync(join(npm, "packages/omo-native/bin/computer-engine.json"), "utf8"),
    )
    expect(pins.release).toBe("5.0.0")
    for (const host of HOSTS) {
      const digest = (path: string) => createHash("sha256").update(readFileSync(path)).digest("hex")
      expect(pins.hosts[host]?.sha256).toBe(digest(join(npm, ".omo/computer-engine", computerEngineArchive(host))))
      for (const file of computerEngineFiles(host)) {
        expect(pins.hosts[host]?.files[file]).toBe(digest(join(assets, `computer-engine-${host}`, file)))
      }
    }

    const { status, stderr } = spawnSync("bash", ["-e", "-c", runBlock(binaryJob, ADOPT, AFTER_ADOPT)], {
      cwd: (() => {
        // The build leg downloads one host's artifact into the same directory; upload-artifact drops the mode bits.
        const leg = join(root, "leg")
        mkdirSync(join(leg, ".omo"), { recursive: true })
        spawnSync("cp", [
          "-R",
          join(root, ".omo/out/desktop-engine-darwin-x64"),
          join(leg, ".omo/desktop-engine-assets"),
        ])
        for (const file of computerEngineFiles("darwin-x64")) {
          chmodSync(join(leg, ".omo/desktop-engine-assets/computer-engine-darwin-x64", file), 0o644)
        }
        spawnSync("ln", ["-s", join(repo, "script"), join(leg, "script")])
        return leg
      })(),
      env: { ...env, PLATFORM: "darwin-x64-baseline" },
      encoding: "utf8",
    })

    expect(status, stderr).toBe(0)
    for (const file of computerEngineFiles("darwin-x64")) {
      expect(readFileSync(join(root, "leg/target/x86_64-apple-darwin/release", file))).toEqual(
        readFileSync(join(assets, "computer-engine-darwin-x64", file)),
      )
    }
  },
)

test("the Mac builds and self-tests both hosts, and the signed engines run again before anything is published", () => {
  const build = runBlock(buildJob, BUILD, PACK)
  const smoke = sliceWorkflowSection(workflow, "  darwin-smoke:\n", "  publish:\n")
  for (const engines of [build, smoke]) {
    expect(engines).toContain("computer-engine-darwin-arm64/omo-computer-engine --selftest")
    expect(engines).toContain(
      "arch -x86_64 .omo/desktop-engine-assets/computer-engine-darwin-x64/omo-computer-engine --selftest",
    )
  }
  // Gatekeeper sees every shipped file, and publish.yml takes only top-level files as release assets.
  expect(smoke).toContain(".omo/desktop-engine-assets/computer-engine-*/omo-computer-*; do")
})
