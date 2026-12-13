/// <reference types="bun-types" />

import { afterEach, describe, expect, test } from "bun:test"
import { spawnSync } from "node:child_process"
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { load } from "js-yaml"
import { z } from "zod"
import { testSigningIdentity } from "./fixtures/test-signing-identity"

/**
 * #16569 security contract: publish-platform's darwin build legs sign on InstaBox macOS (a third-party VM) under the
 * LEAD's binding conditions. A fresh, unsnapshotted instabox-macos VM per darwin build job; the .p12, its password and
 * the App Store Connect key never reach argv or an xtrace log; an always() step deletes the signing keychain and restores
 * the keychain search list; no artifact upload can carry the keychain or a key file. Windows keeps windows-latest.
 */

const workflowPath = new URL("../.github/workflows/publish-platform.yml", import.meta.url)
const signingScript = new URL("../.github/scripts/macos-sign-and-notarize.sh", import.meta.url).pathname
const posixTest = test.skipIf(process.platform === "win32" || spawnSync("openssl", ["version"]).status !== 0)

const Step = z.object({
  name: z.string().optional(),
  if: z.string().optional(),
  run: z.string().optional(),
  uses: z.string().optional(),
  with: z.record(z.string(), z.unknown()).optional(),
})
const Job = z.object({ "runs-on": z.string().optional(), steps: z.array(Step).default([]) })
const jobs = z.object({ jobs: z.record(z.string(), Job) }).parse(load(readFileSync(workflowPath, "utf8"))).jobs
const build = jobs.build
if (!build) throw new Error("publish-platform.yml has no build job")

/** Evaluates the build job's runs-on for one matrix platform the way Actions does for the operators it uses. */
function runnerFor(platform: string, operatorArtifacts: string): string {
  const expression = (build?.["runs-on"] ?? "").replace(/^\$\{\{|\}\}$/g, "")
  const values: Record<string, string> = {
    "matrix.platform": platform,
    "inputs.operator_darwin_artifacts": operatorArtifacts,
  }
  const js = expression
    .replace(/\b(matrix\.platform|inputs\.operator_darwin_artifacts)\b/g, (name) => JSON.stringify(values[name]))
    .replace(/'/g, '"')
  return String(new Function("startsWith", `return (${js})`)((a: string, b: string) => a.startsWith(b)))
}

const roots: string[] = []
afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true })
})

const PASSWORD = "p12-password-must-not-leak-7f3a"
const API_KEY = "-----BEGIN PRIVATE KEY-----api-key-must-not-leak-41c9-----END PRIVATE KEY-----"

/** A macOS-shaped sandbox: stub security/codesign log every argv; the .p12 is real, made by this host's openssl. */
function sandbox() {
  const root = mkdtempSync(join(tmpdir(), "omo-instabox-signing-"))
  roots.push(root)
  const bin = join(root, "bin")
  const runnerTemp = join(root, "runner-temp")
  mkdirSync(bin)
  mkdirSync(runnerTemp)
  const calls = join(root, "calls")
  writeFileSync(calls, "")
  const security = `#!/bin/bash
echo "security $*" >> "${calls}"
case "$1" in
  list-keychains) [ "$2" = -d ] && [ "$#" -eq 3 ] && echo '    "/Users/runner/Library/Keychains/login.keychain-db"' ;;
  find-identity) echo '  1) ABCDEF0123 "Developer ID Application: Test Org (TEAM123456)"' ;;
esac
exit 0
`
  const codesign = `#!/bin/bash
echo "codesign $*" >> "${calls}"
case "$1" in -dv) printf 'TeamIdentifier=TEAM123456\\nflags=0x10000(runtime)\\n' >&2 ;; esac
exit 0
`
  for (const [name, body] of [
    ["security", security],
    ["codesign", codesign],
  ] as const) {
    writeFileSync(join(bin, name), body)
    chmodSync(join(bin, name), 0o755)
  }
  const { cscLink } = testSigningIdentity(root, PASSWORD)
  const binary = join(root, "omo-darwin-arm64")
  writeFileSync(binary, "build output")
  const env: NodeJS.ProcessEnv = {
    ...process.env,
    PATH: `${bin}:${process.env.PATH ?? ""}`,
    RUNNER_TEMP: runnerTemp,
    CSC_LINK: cscLink,
    CSC_KEY_PASSWORD: PASSWORD,
    APPLE_API_KEY: API_KEY,
    APPLE_API_KEY_ID: "KEYID12345",
    APPLE_API_ISSUER: "issuer-0000",
    MACOS_SIGNING_REQUIRED: "true",
  }
  return { root, runnerTemp, calls, binary, cscLink, env }
}

function signOnly(box: ReturnType<typeof sandbox>, shellArgs: readonly string[] = []) {
  return spawnSync(
    "bash",
    [...shellArgs, signingScript, "--sign-only", "--identifier", "ai.sisyphuslabs.omo", box.binary],
    {
      cwd: box.root,
      env: box.env,
      encoding: "utf8",
    },
  )
}

describe("publish-platform darwin build legs on InstaBox macOS (#16569)", () => {
  test.each(["darwin-arm64", "darwin-x64", "darwin-x64-baseline"])(
    "#given %s with hosted darwin artifacts #then it builds on a fresh, unsnapshotted instabox-macos VM",
    (platform) => {
      expect(runnerFor(platform, "")).toBe("instabox-macos")
    },
  )

  test.each([
    ["windows-x64", "", "windows-latest"],
    ["windows-arm64", "", "windows-latest"],
    ["linux-x64", "", "instabox-large"],
    ["darwin-arm64", "operator-darwin-0123456789ab", "instabox-large"],
  ])("#given %s (operator artifacts %j) #then it keeps runner %s", (platform, operator, runner) => {
    expect(runnerFor(platform, operator)).toBe(runner)
  })

  test("#then no artifact upload can carry the signing keychain or a key file", () => {
    const paths = Object.values(jobs)
      .flatMap((job) => job.steps)
      .filter((step) => (step.uses ?? "").startsWith("actions/upload-artifact"))
      .map((step) => String(step.with?.path))
    expect(paths.length).toBeGreaterThan(0)
    for (const path of paths)
      expect(path).not.toMatch(/\.keychain(-db)?\b|\.p12\b|\.p8\b|macos-signing|RUNNER_TEMP|runner\.temp/i)
  })

  posixTest(
    "#given real signing material #when the script signs #then no secret reaches any argv or its output",
    () => {
      const box = sandbox()

      const result = signOnly(box)

      expect(result.status, result.stderr).toBe(0)
      const seen = `${readFileSync(box.calls, "utf8")}\n${result.stdout}\n${result.stderr}`
      for (const secret of [PASSWORD, box.cscLink, API_KEY]) expect(seen).not.toContain(secret)
      expect(seen).toMatch(new RegExp(`security create-keychain -p \\S+ ${box.runnerTemp}/macos-signing\\.`))
    },
  )

  posixTest("#given the script runs under bash -x #then the xtrace log carries no secret", () => {
    const box = sandbox()

    const result = signOnly(box, ["-x"])

    expect(result.status, result.stderr).toBe(0)
    for (const secret of [PASSWORD, box.cscLink, API_KEY]) expect(result.stderr).not.toContain(secret)
  })

  posixTest(
    "#given a signing run killed before its trap #when the always() cleanup step runs #then the keychain is deleted and the search list restored",
    () => {
      const steps = build.steps
      const sign = steps.findIndex((step) => step.name === "Sign and notarize Darwin release binary")
      const cleanup = steps.findIndex((step) => step.name === "Remove Darwin signing keychain")
      expect(cleanup).toBeGreaterThan(sign)
      expect(steps[cleanup]?.if ?? "").toContain("always()")
      expect(steps[cleanup]?.if ?? "").toContain("startsWith(matrix.platform, 'darwin-')")
      const box = sandbox()
      const work = join(box.runnerTemp, "macos-signing.abc123")
      mkdirSync(work)
      writeFileSync(join(work, "signing.keychain-db"), "keychain")
      writeFileSync(join(work, "original-keychains"), "/Users/runner/Library/Keychains/login.keychain-db\n")

      const result = spawnSync("bash", ["-e", "-c", steps[cleanup]?.run ?? ""], {
        cwd: box.root,
        env: box.env,
        encoding: "utf8",
      })

      expect(result.status, result.stderr).toBe(0)
      const calls = readFileSync(box.calls, "utf8")
      expect(calls).toContain(`security delete-keychain ${work}/signing.keychain-db`)
      expect(calls).toContain("security list-keychains -d user -s /Users/runner/Library/Keychains/login.keychain-db")
      expect(existsSync(work)).toBe(false)
    },
  )
})
