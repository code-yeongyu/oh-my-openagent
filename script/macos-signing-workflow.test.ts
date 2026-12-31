/// <reference types="bun-types" />

import { describe, expect, test } from "bun:test"
import { spawnSync } from "node:child_process"
import { createHash } from "node:crypto"
import {
  chmodSync,
  copyFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { load } from "js-yaml"
import { z } from "zod"

import { runBlock } from "./release-workflow-test-steps"

const workflowPath = new URL("../.github/workflows/publish-platform.yml", import.meta.url)
const signingScript = new URL("../.github/scripts/macos-sign-and-notarize.sh", import.meta.url)
const hostedSigningScript = new URL("../.github/scripts/rcodesign-sign-and-notarize.sh", import.meta.url)
const entitlements = new URL("../.github/scripts/omo-bun-executable.entitlements", import.meta.url)
const signingMaterial = ["CSC_LINK", "CSC_KEY_PASSWORD", "APPLE_API_KEY", "APPLE_API_KEY_ID", "APPLE_API_ISSUER"]
// Two gates, each with its reason. Tests that run the signing script against a stubbed macOS toolchain need POSIX bash:
// the script only ever runs on macOS runners, and under Windows bash the PATH stubs cannot shadow the real tools.
// Argument parsing exits before any tool is touched, so it is checked on every platform with a working bash.
const bashRuns = spawnSync("bash", ["-c", "exit 0"]).status === 0
const posixBashTest = test.skipIf(process.platform === "win32" || !bashRuns)
const anyBashTest = test.skipIf(!bashRuns)

const stepsSchema = z.array(
  z.object({
    name: z.string().optional(),
    if: z.string().optional(),
    run: z.string().optional(),
    with: z.record(z.string(), z.unknown()).optional(),
  }),
)
const jobSchema = z.object({ needs: z.union([z.string(), z.array(z.string())]).optional(), steps: stepsSchema })
// js-yaml resolves the anchors build-darwin and the sign jobs share, so each job reads as Actions runs it.
const jobs = z
  .object({
    jobs: z.object({
      "desktop-engine-darwin": jobSchema,
      "sign-desktop-engine-darwin": jobSchema,
      "build-darwin": jobSchema,
      "sign-darwin": jobSchema,
      "darwin-smoke": jobSchema,
      publish: jobSchema,
    }),
  })
  .parse(load(readFileSync(workflowPath, "utf8"))).jobs
const needsOf = (job: z.infer<typeof jobSchema>) => [job.needs ?? []].flat()

function stepIndex(steps: z.infer<typeof stepsSchema>, name: string): number {
  const index = steps.findIndex((step) => step.name === name)
  if (index < 0) throw new Error(`missing workflow step: ${name}`)
  return index
}

/** A repo-shaped sandbox whose `codesign` appends bytes, like a real signature, and logs each call. */
function sandbox(): { root: string; calls: string; env: NodeJS.ProcessEnv } {
  const root = mkdtempSync(join(tmpdir(), "omo-macos-signing-"))
  mkdirSync(join(root, ".github", "scripts"), { recursive: true })
  copyFileSync(signingScript, join(root, ".github", "scripts", "macos-sign-and-notarize.sh"))
  copyFileSync(hostedSigningScript, join(root, ".github", "scripts", "rcodesign-sign-and-notarize.sh"))
  copyFileSync(entitlements, join(root, ".github", "scripts", "omo-bun-executable.entitlements"))
  const bin = join(root, "bin")
  mkdirSync(bin)
  const calls = join(root, "codesign-calls")
  writeFileSync(
    join(bin, "codesign"),
    `#!/bin/bash\necho "$*" >> "${calls}"\nif [ "$1" = --force ]; then printf 'signature' >> "\${@: -1}"; fi\n`,
  )
  chmodSync(join(bin, "codesign"), 0o755)
  writeFileSync(join(bin, "rcodesign"), "#!/bin/bash\nexit 0\n")
  chmodSync(join(bin, "rcodesign"), 0o755)
  const env: NodeJS.ProcessEnv = { ...process.env, PATH: `${bin}:${process.env.PATH ?? ""}` }
  for (const name of [...signingMaterial, "MACOS_SIGNING_REQUIRED"]) delete env[name]
  return { root, calls, env }
}

describe("macOS signing in the platform publish workflow", () => {
  test("signs each Darwin binary after it is built and before it is smoked, uploaded under its release name or published", () => {
    const build = jobs["build-darwin"].steps
    const upload = build[stepIndex(build, "Upload release binary artifact")]
    expect(String(upload?.with?.name)).toStartWith("${{ startsWith(matrix.platform, 'darwin-') && 'unsigned-' || '' }}")
    expect(build.some((step) => /sign-and-notarize/.test(step.run ?? ""))).toBe(false)

    const sign = jobs["sign-darwin"]
    expect(needsOf(sign)).toEqual(["build-darwin"])
    const signs = stepIndex(sign.steps, "Sign and notarize darwin release binaries")
    for (const platform of ["darwin-arm64", "darwin-x64", "darwin-x64-baseline"])
      expect(signs).toBeLessThan(stepIndex(sign.steps, `Upload release-binary-${platform}`))
    expect(needsOf(jobs["darwin-smoke"])).toContain("sign-darwin")
    expect(needsOf(jobs.publish)).toContain("darwin-smoke")

    const engine = jobs["desktop-engine-darwin"].steps
    expect(engine.some((step) => /sign-and-notarize/.test(step.run ?? ""))).toBe(false)
    const signEngine = jobs["sign-desktop-engine-darwin"]
    expect(needsOf(signEngine)).toEqual(["desktop-engine-darwin"])
    const signsEngine = stepIndex(signEngine.steps, "Sign helpers and sign and notarize engines")
    expect(signsEngine).toBeLessThan(stepIndex(signEngine.steps, "Upload desktop-engine-darwin-arm64"))
    expect(signsEngine).toBeLessThan(stepIndex(signEngine.steps, "Upload desktop-engine-darwin-x64"))
  })

  test("builds the Darwin engine trust helper keyless and signs and verifies it before the engine artifact is uploaded", () => {
    const engine = jobs["desktop-engine-darwin"].steps
    expect(engine[stepIndex(engine, "Build Darwin desktop engines and their helpers")]?.run).toContain(
      "cargo build --release -p omo-engine-trust-helper",
    )
    const steps = jobs["sign-desktop-engine-darwin"].steps
    const sign = stepIndex(steps, "Sign helpers and sign and notarize engines")
    const verify = stepIndex(steps, "Verify engine signatures and notarization")
    const run = steps[sign]?.run ?? ""
    expect(run.indexOf('rcodesign-sign-and-notarize.sh" --sign-only')).toBeGreaterThanOrEqual(0)
    expect(verify).toBeGreaterThan(sign)
    expect(verify).toBeLessThan(stepIndex(steps, "Upload desktop-engine-darwin-arm64"))
  })

  posixBashTest("the digest darwin-smoke checks describes the signed bytes, not the unsigned build output", () => {
    const root = mkdtempSync(join(tmpdir(), "omo-rcodesign-digest-"))
    try {
      mkdirSync(join(root, ".github", "scripts"), { recursive: true })
      copyFileSync(
        new URL("../.github/scripts/rcodesign-sign-and-notarize.sh", import.meta.url),
        join(root, ".github", "scripts", "rcodesign-sign-and-notarize.sh"),
      )
      copyFileSync(entitlements, join(root, ".github", "scripts", "omo-bun-executable.entitlements"))
      const bin = join(root, "bin")
      mkdirSync(bin)
      // Ad-hoc mode (no material, not required): rcodesign appends bytes, like a real signature.
      writeFileSync(
        join(bin, "rcodesign"),
        `#!/bin/bash
if [ "$1" = sign ]; then printf 'signature' >> "\${@: -1}"; fi
`,
      )
      chmodSync(join(bin, "rcodesign"), 0o755)
      const binaries = join(root, ".omo", "release-binaries")
      mkdirSync(binaries, { recursive: true })
      writeFileSync(join(binaries, "omo-runtime-capabilities.json"), '{"keychainHandoff":1}\n')
      const platforms = ["darwin-arm64", "darwin-x64", "darwin-x64-baseline"]
      for (const platform of platforms) writeFileSync(join(binaries, `omo-${platform}`), "unsigned build output")
      const env: NodeJS.ProcessEnv = { ...process.env, PATH: `${bin}:${process.env.PATH ?? ""}` }
      for (const name of [...signingMaterial, "MACOS_SIGNING_REQUIRED"]) delete env[name]
      const workflow = readFileSync(workflowPath, "utf8")
      const check = runBlock(
        workflow,
        "      - name: Refuse binaries that differ from what build-darwin built\n",
        "      - name: Sign and notarize darwin release binaries\n",
      )
      if (!Bun.which("sha256sum")) {
        writeFileSync(join(bin, "sha256sum"), '#!/bin/bash\nexec shasum -a 256 "$@"\n', { mode: 0o755 })
      }
      const inputs = join(root, "github-inputs")
      const digest = (platform: string) =>
        createHash("sha256")
          .update(readFileSync(join(binaries, `omo-${platform}`)))
          .digest("hex")
      const checkBuild = (overrides: Record<string, string> = {}) =>
        spawnSync("bash", ["-c", check], {
          cwd: root,
          env: {
            ...env,
            DARWIN_ARM64: digest("darwin-arm64"),
            DARWIN_X64: digest("darwin-x64"),
            DARWIN_X64_BASELINE: digest("darwin-x64-baseline"),
            ...overrides,
            GITHUB_OUTPUT: inputs,
          },
          encoding: "utf8",
        })
      const empty = checkBuild({ DARWIN_ARM64: "" })
      expect(empty.status).not.toBe(0)
      expect(existsSync(inputs)).toBe(false)
      const wrong = checkBuild({ DARWIN_ARM64: "0".repeat(64) })
      expect(wrong.status).not.toBe(0)
      expect(existsSync(inputs)).toBe(false)
      const checked = checkBuild()
      expect(checked.status, checked.stderr).toBe(0)
      const file = ".omo/release-binaries/omo-darwin-arm64"
      const files = platforms.map((platform) => `.omo/release-binaries/omo-${platform}`).join(" ")
      expect(readFileSync(inputs, "utf8")).toBe(`files=${files}\n`)
      const sign = runBlock(
        workflow,
        "      - name: Sign and notarize darwin release binaries\n",
        "      - name: Verify darwin release binary signatures and notarization\n",
      )
      const digestStep = runBlock(
        workflow,
        "      - name: Record signed digests\n",
        "      - name: Upload release-binary-darwin-arm64\n",
      )
      const output = join(root, "github-output")

      const result = spawnSync("bash", ["-e", "-c", `${sign}\n${digestStep}`], {
        cwd: root,
        env: { ...env, FILES: files, GITHUB_OUTPUT: output },
        encoding: "utf8",
      })

      expect(result.status, result.stderr).toBe(0)
      const signed = readFileSync(join(binaries, "omo-darwin-arm64"))
      expect(signed.toString()).toBe("unsigned build outputsignature")
      const lines = platforms
        .map((platform) => {
          const bytes = readFileSync(join(binaries, `omo-${platform}`))
          return `${createHash("sha256").update(bytes).digest("hex")}  omo-${platform}\n`
        })
        .join("")
      expect(readFileSync(join(binaries, "SHA256SUMS"), "utf8")).toBe(lines)
      expect(readFileSync(output, "utf8")).toBe(`sha256sums<<EOF\n${lines}EOF\n`)
      expect(file).toBe(".omo/release-binaries/omo-darwin-arm64")
    } finally {
      rmSync(root, { recursive: true, force: true })
    }
  })

  posixBashTest("refuses to ship an unsigned binary when signing is required and material is missing", () => {
    const { root, calls, env } = sandbox()
    try {
      const binary = join(root, "omo-darwin-arm64")
      writeFileSync(binary, "unsigned build output")

      const result = spawnSync(
        "bash",
        [join(root, ".github", "scripts", "macos-sign-and-notarize.sh"), "--identifier", "ai.sisyphuslabs.omo", binary],
        {
          cwd: root,
          env: { ...env, MACOS_SIGNING_REQUIRED: "true", CSC_LINK: "present" },
          encoding: "utf8",
        },
      )

      expect(result.status).toBe(1)
      expect(result.stderr).toContain("CSC_KEY_PASSWORD")
      expect(existsSync(calls)).toBe(false)
      expect(readFileSync(binary, "utf8")).toBe("unsigned build output")
    } finally {
      rmSync(root, { recursive: true, force: true })
    }
  })

  posixBashTest("every required platform signer fails with missing signing material", () => {
    for (const job of ["sign-capture-helpers", "sign-keychain-helper", "sign-desktop-engine-darwin", "sign-darwin"]) {
      const { root, env } = sandbox()
      try {
        const binary = join(root, `${job}-darwin`)
        writeFileSync(binary, "unsigned build output")
        const result = spawnSync(
          "bash",
          [
            join(root, ".github", "scripts", "rcodesign-sign-and-notarize.sh"),
            "--sign-only",
            "--identifier",
            "x.y",
            binary,
          ],
          { cwd: root, env: { ...env, MACOS_SIGNING_REQUIRED: "true" }, encoding: "utf8" },
        )
        expect(result.status, job).toBe(1)
        expect(result.stderr, job).toContain("CSC_LINK")
        expect(readFileSync(binary, "utf8"), job).toBe("unsigned build output")
      } finally {
        rmSync(root, { recursive: true, force: true })
      }
    }
  })
})

/** Feeds the script through stdin, so a CRLF checkout on Windows parses as the LF file the macOS runners execute. */
function runSigningArgs(args: readonly string[]) {
  const script = readFileSync(signingScript, "utf8").replace(/\r\n/g, "\n")
  const env: NodeJS.ProcessEnv = { ...process.env }
  for (const name of [...signingMaterial, "MACOS_SIGNING_REQUIRED"]) delete env[name]
  return spawnSync("bash", ["-s", "--", ...args], { cwd: tmpdir(), env, input: script, encoding: "utf8" })
}

describe("signing script arguments", () => {
  // Guards the CLI contract the publish workflow calls: bad invocations exit 2 with a reason, before any signing tool runs.
  anyBashTest("rejects a missing identifier or file list, an unknown option, and a missing file", () => {
    const cases = [
      [[], "usage:"],
      [["--identifier", "ai.sisyphuslabs.omo"], "usage:"],
      [["--identifier", "ai.sisyphuslabs.omo", "--bogus"], "unknown option: --bogus"],
      [["--identifier", "ai.sisyphuslabs.omo", "omo-no-such-binary"], "not a file: omo-no-such-binary"],
    ] as const
    for (const [args, reason] of cases) {
      const result = runSigningArgs(args)
      expect(result.status, `${args.join(" ")}: ${result.stderr}`).toBe(2)
      expect(result.stderr).toContain(reason)
    }
  })
})
