/// <reference types="bun-types" />

import { describe, expect, test } from "bun:test"
import { spawnSync } from "node:child_process"
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { load } from "js-yaml"
import { z } from "zod"

import { evaluate } from "../test-support/github-expression"

/**
 * #16569 contract for publish-platform's darwin chain: hosted builds (macOS only where a native compile or run is
 * required, keyless), every Developer ID signature and notarization on a minimal hosted Ubuntu job (rcodesign), each
 * artifact handed on by name and checked by sha256, and the darwin legs published only after a keyless macOS job ran
 * the signed bytes. js-yaml resolves the workflow's anchors, so each job is read as Actions runs it.
 */

const StepSchema = z
  .object({
    name: z.string().optional(),
    if: z.string().optional(),
    run: z.string().optional(),
    uses: z.string().optional(),
    env: z.record(z.string(), z.unknown()).optional(),
    with: z.record(z.string(), z.unknown()).optional(),
  })
  .passthrough()
const JobSchema = z
  .object({
    if: z.string().optional(),
    needs: z.union([z.string(), z.array(z.string())]).optional(),
    "runs-on": z.string().optional(),
    outputs: z.record(z.string(), z.string()).optional(),
    strategy: z
      .object({ matrix: z.record(z.string(), z.unknown()) })
      .partial()
      .optional(),
    steps: z.array(StepSchema).default([]),
  })
  .passthrough()
type Job = z.infer<typeof JobSchema>
type Step = z.infer<typeof StepSchema>

const text = readFileSync(new URL("../.github/workflows/publish-platform.yml", import.meta.url), "utf8")
const jobs = z.object({ jobs: z.record(z.string(), JobSchema) }).parse(load(text)).jobs

function job(name: string): Job {
  const found = jobs[name]
  if (!found) throw new Error(`publish-platform.yml has no ${name} job`)
  return found
}

function needsOf(entry: Job): string[] {
  return entry.needs === undefined ? [] : [entry.needs].flat()
}

function upstream(name: string): Set<string> {
  const seen = new Set<string>()
  const visit = (current: string) => {
    for (const dep of needsOf(job(current))) {
      if (seen.has(dep)) continue
      seen.add(dep)
      visit(dep)
    }
  }
  visit(name)
  return seen
}

function stepIndex(entry: Job, predicate: (step: Step) => boolean, label: string): number {
  const index = entry.steps.findIndex(predicate)
  if (index < 0) throw new Error(`missing step: ${label}`)
  return index
}

const runIncludes = (needle: string) => (step: Step) => (step.run ?? "").includes(needle)
const uploads = (entry: Job) => entry.steps.filter((step) => (step.uses ?? "").startsWith("actions/upload-artifact"))

const SIGNING_SECRET = /secrets\.(CSC_LINK|CSC_KEY_PASSWORD|APPLE_API_KEY|APPLE_API_KEY_ID|APPLE_API_ISSUER)\b/
const HOSTED_UBUNTU = /^ubuntu-\d+\.\d+$/
const SIGN_JOBS = [
  "sign-darwin-addons",
  "sign-capture-helpers",
  "sign-desktop-engine-darwin",
  "sign-darwin",
  "sign-keychain-helper",
]
const MACOS_JOBS = ["darwin-helpers", "darwin-smoke", "desktop-engine-darwin"]
const posixBashTest = test.skipIf(process.platform === "win32" || spawnSync("bash", ["-c", "exit 0"]).status !== 0)

describe("publish-platform darwin chain (#16569)", () => {
  test("#then only the five sign jobs read Developer ID material, each on a literal hosted Ubuntu label", () => {
    const holders = Object.entries(jobs).filter(([, entry]) => SIGNING_SECRET.test(JSON.stringify(entry)))
    expect(holders.map(([name]) => name).sort()).toEqual([...SIGN_JOBS].sort())
    for (const [name, entry] of holders) {
      expect({ name, runsOn: entry["runs-on"] }).toEqual({ name, runsOn: expect.stringMatching(HOSTED_UBUNTU) })
    }
  })

  test("#then no job on a non-hosted runner can read any secret", () => {
    for (const [name, entry] of Object.entries(jobs)) {
      const runsOn = entry["runs-on"] ?? ""
      if (/^(ubuntu|windows|macos)-[\w.-]+$/.test(runsOn)) continue
      expect({ name, secrets: JSON.stringify(entry).match(/secrets\.\w+/g) ?? [] }).toEqual({ name, secrets: [] })
    }
  })

  test("#then the macOS jobs are keyless, use the pinned hosted toolchain for builds, and form one chain so a release holds one Mac at a time", () => {
    const macos = Object.entries(jobs).filter(([, entry]) => /macos/.test(entry["runs-on"] ?? ""))
    expect(macos.map(([name, entry]) => [name, entry["runs-on"]]).sort()).toEqual(
      MACOS_JOBS.map((name) => [name, name === "darwin-smoke" ? "instabox-macos" : "macos-26"]),
    )
    for (const name of ["darwin-helpers", "desktop-engine-darwin"]) {
      expect(job(name).env).toEqual({ DEVELOPER_DIR: "/Applications/Xcode_26.6.app/Contents/Developer" })
      expect(job(name).steps.some(runIncludes("xcodebuild -version"))).toBe(true)
    }
    for (const name of MACOS_JOBS) expect(job(name).strategy?.matrix).toBeUndefined()
    expect(upstream("desktop-engine-darwin").has("darwin-helpers")).toBe(true)
    expect(upstream("darwin-smoke").has("desktop-engine-darwin")).toBe(true)
  })

  test.each([
    ["sign-capture-helpers", "darwin-helpers"],
    ["sign-keychain-helper", "darwin-helpers"],
    ["sign-desktop-engine-darwin", "desktop-engine-darwin"],
    ["sign-darwin", "build-darwin"],
  ])("#given %s #then it refuses input whose sha256 differs from %s's output before it signs", (name, producer) => {
    const entry = job(name)
    expect(needsOf(entry)).toContain(producer)
    const check = stepIndex(
      entry,
      (step) =>
        JSON.stringify(step.env ?? {}).includes(`needs.${producer}.outputs.`) && /sha256sum -c/.test(step.run ?? ""),
      `${name} digest check`,
    )
    const sign = stepIndex(entry, runIncludes("rcodesign-sign-and-notarize.sh"), `${name} signing`)
    expect(check).toBeLessThan(sign)
  })

  test.each([
    ["sign-capture-helpers", "--sign-only \\\n  --identifier ai.sisyphuslabs.senpi-desktop-engine", false],
    ["sign-keychain-helper", "--identifier com.mengmota.omo-keychain-helper", true],
    ["sign-desktop-engine-darwin", "--sign-only \\\n  --identifier ai.sisyphuslabs.omo-engine-trust-helper", true],
    ["sign-desktop-engine-darwin", "--identifier ai.sisyphuslabs.senpi-desktop-engine \\\n", true],
    [
      "sign-darwin",
      "--identifier ai.sisyphuslabs.omo \\\n  --entitlements .github/scripts/omo-bun-executable.entitlements",
      true,
    ],
  ])(
    "#given %s #then it signs with rcodesign as %j and verifies on Linux before any upload",
    (name, args, notarized) => {
      const entry = job(name)
      const sign = stepIndex(entry, runIncludes("rcodesign-sign-and-notarize.sh"), `${name} signing`)
      expect((entry.steps[sign]?.run ?? "").replace(/^ +/gm, "  ")).toContain(args.replace(/^ +/gm, "  "))
      expect(entry.steps.filter(runIncludes("macos-sign-and-notarize.sh"))).toEqual([])
      const verify = stepIndex(entry, runIncludes("darwin-signature-verify.ts"), `${name} verify`)
      expect(verify).toBeGreaterThan(sign)
      if (notarized) expect(entry.steps[verify]?.run ?? "").toContain("--notarized")
      const install = stepIndex(entry, runIncludes("install-rcodesign.sh"), `${name} rcodesign install`)
      expect(install).toBeLessThan(sign)
      for (const upload of uploads(entry)) expect(entry.steps.indexOf(upload)).toBeGreaterThan(verify)
    },
  )

  test("#then one hosted job attests the checked build and signing outputs before delivery", () => {
    const action = "actions/attest-build-provenance@4d101475d8b20a2381f78447822ac1eab6504dd8"
    const entry = job("attest-darwin")
    expect(entry["runs-on"]).toBe("ubuntu-24.04")
    expect(entry.permissions).toEqual({ contents: "read", "id-token": "write", attestations: "write" })
    expect(entry.if).toContain("needs.shipped-runner-guard.result == 'success'")
    expect(entry.needs).toContain("shipped-runner-guard")
    expect(JSON.stringify(entry)).not.toMatch(/secrets|checkout|github.workspace|\.github\//i)
    expect(entry.steps.flatMap((step) => step.uses ?? [])).toEqual([
      "actions/download-artifact@9000827ccba6bdab643e8b6fd33ac0654aef8333",
      action,
      action,
    ])
    const check = stepIndex(entry, (step) => step.id === "checked", "check digests")
    const producers = [
      "darwin-helpers",
      "desktop-engine-darwin",
      "build-darwin",
      "sign-keychain-helper",
      "sign-desktop-engine-darwin",
      "sign-darwin",
    ]
    expect(needsOf(entry)).toContain("shipped-runner-guard")
    expect(needsOf(entry).sort()).toEqual([...producers, "shipped-runner-guard"].sort())
    for (const name of producers) {
      expect(job(name).permissions).toEqual({ contents: "read" })
      // The digests of the programs themselves. Artifact ids and npm payload digests belong to other hand-overs.
      const digests = Object.keys(job(name).outputs ?? {}).filter((key) => !/^(asset-|payload-|keychain_)/.test(key))
      expect(digests, name).not.toEqual([])
      for (const field of digests)
        expect(Object.values(entry.steps[check].env ?? {})).toContain("${{ needs." + name + ".outputs." + field + " }}")
    }
    for (const name of SIGN_JOBS) expect(job(name).steps.some((step) => step.uses === action)).toBe(false)
    const attest = entry.steps.filter((step) => step.uses === action)
    expect(attest.map((step) => step.with?.["subject-path"])).toEqual([
      "${{ steps.checked.outputs.unsigned }}",
      "${{ steps.checked.outputs.signed }}",
    ])
    for (const step of attest) {
      expect(entry.steps.indexOf(step)).toBeGreaterThan(check)
      expect(step.if).toBeUndefined()
    }
    const caller = z
      .object({ jobs: z.record(z.string(), JobSchema) })
      .parse(load(readFileSync(new URL("../.github/workflows/publish.yml", import.meta.url), "utf8"))).jobs
    expect(caller["publish-platform"].permissions).toMatchObject({ "id-token": "write", attestations: "write" })
    expect(caller.release.if).toContain("needs.publish-platform.outputs.darwin_attested == 'success'")
    expect(needsOf(job("pack-platform"))).toContain("attest-darwin")
    expect(needsOf(job("publish"))).toContain("attest-darwin")
    const pack = job("pack-platform").steps.find((step) => step.name === "Pack smoked platform packages")
    expect(pack?.env?.DARWIN_ATTEST_RESULT).toBe("${{ needs.attest-darwin.result }}")
  })

  test("#given a failed, skipped or cancelled runner guard #then Darwin attestation cannot run", () => {
    const github = { repository: "code-yeongyu/oh-my-openagent", event_name: "workflow_dispatch" }
    const inputs = { operator_darwin_artifacts: "", dry_run: false }
    const needs = {
      "shipped-runner-guard": { result: "success" },
      "darwin-helpers": { result: "success" },
      "desktop-engine-darwin": { result: "success" },
      "build-darwin": { result: "success" },
      "sign-keychain-helper": { result: "success" },
      "sign-desktop-engine-darwin": { result: "success" },
      "sign-darwin": { result: "success" },
    }
    for (const result of ["success", "failure", "skipped", "cancelled"]) {
      expect(
        evaluate(job("attest-darwin").if, {
          github,
          inputs,
          needs: { ...needs, "shipped-runner-guard": { result } },
        }),
        `attest-darwin with guard ${result}`,
      ).toBe(result === "success")
    }
  })

  test("#given signing material is missing #then every Darwin signer fails closed and verifies unconditionally", () => {
    for (const name of ["sign-capture-helpers", "sign-keychain-helper", "sign-desktop-engine-darwin", "sign-darwin"]) {
      const entry = job(name)
      const signing = entry.steps.find((step) => step.name?.startsWith("Sign"))
      expect(signing?.env?.MACOS_SIGNING_REQUIRED, name).toBe("true")
      const verification = entry.steps.find((step) => step.name?.startsWith("Verify"))
      expect(verification?.if, name).toBeUndefined()
    }
  })

  test("#given Darwin attestation failed, skipped or cancelled #then platform publishing is held back", () => {
    const github = { repository: "code-yeongyu/oh-my-openagent", event_name: "workflow_dispatch" }
    const needs = {
      "shipped-runner-guard": { result: "success" },
      "pack-platform": { result: "success" },
      "darwin-smoke": { result: "success" },
      "attest-darwin": { result: "success" },
    }
    for (const result of ["success", "failure", "skipped", "cancelled"]) {
      expect(
        evaluate(job("publish").if, {
          github,
          inputs: { operator_darwin_artifacts: "", dry_run: false },
          needs: { ...needs, "attest-darwin": { result } },
        }),
        `publish with attestation ${result}`,
      ).toBe(result === "success")
    }
    for (const result of ["success", "failure", "skipped", "cancelled"]) {
      expect(
        evaluate(job("publish").if, {
          github,
          inputs: { operator_darwin_artifacts: "operator-darwin-source", dry_run: false },
          needs: { ...needs, "attest-darwin": { result } },
        }),
        `operator publish with attestation ${result}`,
      ).toBe(true)
    }
  })

  test("#then the native addon handoff is mandatory before the Darwin release binary build", () => {
    const signer = job("sign-darwin-addons")
    expect(signer.permissions).toEqual({ contents: "read" })
    const fetch = stepIndex(signer, runIncludes("darwin-addons.ts .omo/addons"), "locked archives")
    const sign = stepIndex(signer, runIncludes("rcodesign-sign-and-notarize.sh --sign-only"), "sign addons")
    const verify = stepIndex(signer, runIncludes("darwin-signature-verify.ts"), "verify addons")
    expect(fetch).toBeLessThan(sign)
    expect(sign).toBeLessThan(verify)
    expect(signer.steps[sign].env?.MACOS_SIGNING_REQUIRED).toBe("true")
    expect(signer.steps[verify].if).toBeUndefined()
    for (const kind of ["senpi-grep", "senpi-pty", "darwin-platform"]) {
      for (const index of [sign, verify]) expect(signer.steps[index].run).toContain("ai.sisyphuslabs.omo." + kind)
    }
    expect(verify).toBeLessThan(signer.steps.indexOf(uploads(signer)[0]))
    const build = job("build-darwin")
    expect(build.if).toContain("needs.sign-darwin-addons.result == 'success'")
    expect(build.env).toMatchObject({ DARWIN_ADDONS_SHA256: "${{ needs.sign-darwin-addons.outputs.sha256 }}" })
    const stage = stepIndex(build, runIncludes("tar -xf .omo/signed/darwin-addons.tar"), "stage addons")
    expect(build.steps[stage].run).toContain("sha256sum -c -")
    const compile = stepIndex(build, runIncludes("script/build-omo-binary.ts"), "build")
    expect(stage).toBeLessThan(compile)
    expect(build.steps[compile].run).toContain('export OMO_SIGNED_DARWIN_ADDONS="$PWD/.omo/addons"')
    expect(job("darwin-smoke").steps.filter(runIncludes("darwin-runtime-verify.ts"))).toHaveLength(2)
  })

  test("#then the keychain helper is always Developer ID signed and checked against its exact requirement", () => {
    const entry = job("sign-keychain-helper")
    const sign = entry.steps[stepIndex(entry, runIncludes("rcodesign-sign-and-notarize.sh"), "keychain signing")]
    expect(sign?.env?.MACOS_SIGNING_REQUIRED).toBe("true")
    const verify = entry.steps[stepIndex(entry, runIncludes("darwin-signature-verify.ts"), "keychain verify")]
    expect(verify?.if).toBeUndefined()
    expect(verify?.run ?? "").toContain("--keychain-helper")
  })

  test("#then darwin release binaries build with the build job's own steps on hosted Ubuntu and upload unsigned", () => {
    const build = job("build")
    const darwin = job("build-darwin")
    expect(darwin.steps).toEqual(build.steps)
    expect(darwin["runs-on"]).toBe("ubuntu-24.04")
    expect(darwin.strategy?.matrix?.platform).toEqual(["darwin-arm64", "darwin-x64", "darwin-x64-baseline"])
    expect(JSON.stringify(build.strategy)).not.toContain("darwin-")
    expect(needsOf(darwin).sort()).toEqual([
      "operator-darwin",
      "sign-darwin-addons",
      "sign-desktop-engine-darwin",
      "sign-keychain-helper",
    ])
    const upload = uploads(build).find((step) => String(step.with?.name).includes("release-binary-"))
    expect(String(upload?.with?.name)).toBe(
      `\${{ startsWith(matrix.platform, 'darwin-') && 'unsigned-' || '' }}release-binary-\${{ matrix.platform }}`,
    )
    for (const platform of ["darwin-arm64", "darwin-x64", "darwin-x64-baseline"])
      expect(darwin.outputs?.[platform]).toBe(`\${{ steps.unsigned-digest.outputs.${platform} }}`)
  })

  test("#then only the sign jobs and the verified operator path upload signed darwin artifacts", () => {
    const signedName = /^(release-binary-darwin-|desktop-engine-darwin-|keychain-helper$|release-binary-omo-keychain$)/
    for (const [name, entry] of Object.entries(jobs)) {
      for (const upload of uploads(entry)) {
        const artifact = String(upload.with?.name)
        if (!signedName.test(artifact)) continue
        expect({ name, artifact, allowed: [...SIGN_JOBS, "operator-darwin"].includes(name) }).toEqual({
          name,
          artifact,
          allowed: true,
        })
      }
    }
  })

  test("#then no artifact upload can carry a key file", () => {
    const paths = Object.values(jobs)
      .flatMap((entry) => uploads(entry))
      .map((step) => String(step.with?.path))
    expect(paths.length).toBeGreaterThan(0)
    for (const path of paths)
      expect(path).not.toMatch(/\.keychain(-db)?\b|\.p12\b|\.p8\b|\.pem\b|RUNNER_TEMP|runner\.temp/i)
  })

  test("#then darwin-smoke checks the signed bytes, codesign and Gatekeeper, then runs them, before publish", () => {
    const smoke = job("darwin-smoke")
    expect(needsOf(smoke).sort()).toEqual(["sign-darwin", "sign-desktop-engine-darwin"])
    const digest = stepIndex(smoke, runIncludes("shasum -a 256 -c SHA256SUMS"), "signed digest check")
    const gatekeeper = stepIndex(smoke, runIncludes("codesign --verify --strict"), "codesign and Gatekeeper")
    expect(smoke.steps[gatekeeper]?.run ?? "").toContain('bash .github/scripts/await-gatekeeper.sh "${files[@]}"')
    expect(smoke.steps[gatekeeper]?.run ?? "").toContain("(${#files[@]} == 0)")
    expect(smoke.steps[gatekeeper]?.env).toEqual({ MACOS_SIGNING_REQUIRED: "true" })
    const run = stepIndex(smoke, runIncludes('"$BIN" --version'), "release binary smoke")
    expect(smoke.steps[run]?.run ?? "").toContain("bun script/keychain-helper-release.ts verify")
    expect(digest).toBeLessThan(gatekeeper)
    expect(gatekeeper).toBeLessThan(run)

    const publish = job("publish")
    expect(needsOf(publish)).toContain("darwin-smoke")
    expect(needsOf(publish)).toContain("pack-platform")
    expect(needsOf(job("verify-platform-upload"))).toContain("pack-platform")
    const pack = job("pack-platform")
    expect(needsOf(pack)).toContain("darwin-smoke")
    const gate = pack.steps.find((step) => step.name === "Pack smoked platform packages")
    expect(gate?.env?.OPERATOR_DARWIN).toBe(`\${{ inputs.operator_darwin_artifacts }}`)
    expect(gate?.env?.DARWIN_SMOKE_RESULT).toBe(`\${{ needs.darwin-smoke.result }}`)
  })

  posixBashTest("#then darwin-smoke collects every signed file before asking Gatekeeper", () => {
    const root = mkdtempSync(join(tmpdir(), "darwin-smoke-step-"))
    try {
      const release = join(root, ".omo", "release-binaries")
      const engines = join(root, ".omo", "desktop-engine-assets")
      const scripts = join(root, ".github", "scripts")
      const bin = join(root, "bin")
      mkdirSync(release, { recursive: true })
      mkdirSync(engines, { recursive: true })
      mkdirSync(scripts, { recursive: true })
      mkdirSync(bin, { recursive: true })
      const files = [
        ".omo/release-binaries/omo-darwin-arm64",
        ".omo/release-binaries/omo-darwin-x64",
        ".omo/release-binaries/omo-darwin-x64-baseline",
        ".omo/desktop-engine-assets/senpi-desktop-engine-darwin-arm64",
        ".omo/desktop-engine-assets/senpi-desktop-engine-darwin-x64",
      ]
      for (const file of files) writeFileSync(join(root, file), "signed")
      writeFileSync(
        join(bin, "codesign"),
        `#!/bin/bash
if [ "$1" = "-dv" ]; then
  echo Identifier=test
  echo TeamIdentifier=test
  echo Timestamp=test
  echo "Runtime Version=test"
fi
`,
      )
      writeFileSync(
        join(scripts, "await-gatekeeper.sh"),
        `#!/bin/bash
printf '%s\\n' "$@" > "${join(root, "gatekeeper-args")}"
`,
      )
      chmodSync(join(bin, "codesign"), 0o755)
      chmodSync(join(scripts, "await-gatekeeper.sh"), 0o755)
      const step = job("darwin-smoke").steps.find((entry) => (entry.run ?? "").includes("files+=("))
      const result = spawnSync("bash", ["-c", step?.run ?? ""], {
        cwd: root,
        env: { ...process.env, PATH: `${bin}:${process.env.PATH ?? ""}`, MACOS_SIGNING_REQUIRED: "true" },
        encoding: "utf8",
      })
      expect(result.status, result.stderr).toBe(0)
      expect(readFileSync(join(root, "gatekeeper-args"), "utf8").trim().split("\n")).toEqual(files)
    } finally {
      rmSync(root, { recursive: true, force: true })
    }
  })

  posixBashTest("#then darwin-smoke refuses to call Gatekeeper when its required smoke flag is absent", () => {
    const root = mkdtempSync(join(tmpdir(), "darwin-smoke-flag-"))
    try {
      const release = join(root, ".omo", "release-binaries")
      const engines = join(root, ".omo", "desktop-engine-assets")
      const scripts = join(root, ".github", "scripts")
      const bin = join(root, "bin")
      mkdirSync(release, { recursive: true })
      mkdirSync(engines, { recursive: true })
      mkdirSync(scripts, { recursive: true })
      mkdirSync(bin, { recursive: true })
      for (const file of [join(release, "omo-darwin-arm64"), join(engines, "senpi-desktop-engine-darwin-arm64")])
        writeFileSync(file, "signed")
      writeFileSync(join(bin, "codesign"), "#!/bin/bash\necho Identifier=test\n")
      writeFileSync(join(scripts, "await-gatekeeper.sh"), "#!/bin/bash\necho called > gatekeeper-called\n")
      chmodSync(join(bin, "codesign"), 0o755)
      chmodSync(join(scripts, "await-gatekeeper.sh"), 0o755)
      const step = job("darwin-smoke").steps.find((entry) => (entry.run ?? "").includes("files+=("))
      const result = spawnSync("bash", ["-c", step?.run ?? ""], {
        cwd: root,
        env: { ...process.env, PATH: `${bin}:${process.env.PATH ?? ""}` },
        encoding: "utf8",
      })
      expect(result.status).toBe(1)
      expect(result.stderr).toContain("No signed Darwin files were available")
      expect(() => readFileSync(join(root, "gatekeeper-called"))).toThrow()
    } finally {
      rmSync(root, { recursive: true, force: true })
    }
  })

  posixBashTest("#then darwin-smoke refuses Gatekeeper when the CLI binaries are absent", () => {
    const root = mkdtempSync(join(tmpdir(), "darwin-smoke-cli-"))
    try {
      const release = join(root, ".omo", "release-binaries")
      const engines = join(root, ".omo", "desktop-engine-assets")
      const scripts = join(root, ".github", "scripts")
      const bin = join(root, "bin")
      mkdirSync(release, { recursive: true })
      mkdirSync(engines, { recursive: true })
      mkdirSync(scripts, { recursive: true })
      mkdirSync(bin, { recursive: true })
      writeFileSync(join(engines, "senpi-desktop-engine-darwin-arm64"), "signed")
      writeFileSync(join(engines, "senpi-desktop-engine-darwin-x64"), "signed")
      writeFileSync(
        join(bin, "codesign"),
        "#!/bin/bash\necho Identifier=test\necho TeamIdentifier=test\necho Timestamp=test\necho 'Runtime Version=test'\n",
      )
      writeFileSync(join(scripts, "await-gatekeeper.sh"), "#!/bin/bash\necho called > gatekeeper-called\n")
      chmodSync(join(bin, "codesign"), 0o755)
      chmodSync(join(scripts, "await-gatekeeper.sh"), 0o755)
      const step = job("darwin-smoke").steps.find((entry) => (entry.run ?? "").includes("files+=("))
      const result = spawnSync("bash", ["-c", step?.run ?? ""], {
        cwd: root,
        env: { ...process.env, PATH: `${bin}:${process.env.PATH ?? ""}`, MACOS_SIGNING_REQUIRED: "true" },
        encoding: "utf8",
      })
      expect(result.status).not.toBe(0)
      expect(result.stderr).toContain("No signed Darwin CLI binary")
      expect(() => readFileSync(join(root, "gatekeeper-called"))).toThrow()
    } finally {
      rmSync(root, { recursive: true, force: true })
    }
  })

  posixBashTest("#then the x64 runtime smoke requires both x64 binaries", () => {
    const root = mkdtempSync(join(tmpdir(), "darwin-smoke-x64-"))
    try {
      mkdirSync(join(root, ".omo", "release-binaries"), { recursive: true })
      const step = job("darwin-smoke").steps.find((entry) => entry.name === "Check the unpacked x64 Darwin runtimes")
      const result = spawnSync("bash", ["-c", step?.run ?? ""], {
        cwd: root,
        env: { ...process.env, OMO_AI_VERSION: "9.9.9" },
        encoding: "utf8",
      })
      expect(result.status).not.toBe(0)
    } finally {
      rmSync(root, { recursive: true, force: true })
    }
  })

  test("#then darwin-smoke has no conditional smoke step for the release binary", () => {
    const smoke = job("darwin-smoke")
    for (const name of [
      "Smoke the signed darwin-arm64 release binary",
      "Check the unpacked x64 Darwin runtimes",
      "Check signatures and Gatekeeper",
    ]) {
      expect(smoke.steps.find((step) => step.name === name)?.if, name).toBeUndefined()
    }
  })

  test("#then operator-built darwin artifacts skip the whole chain", () => {
    for (const name of [
      ...MACOS_JOBS,
      "attest-darwin",
      "sign-darwin-addons",
      "sign-capture-helpers",
      "sign-keychain-helper",
      "sign-desktop-engine-darwin",
      "sign-darwin",
    ])
      expect({ name, guarded: (job(name).if ?? "").includes("inputs.operator_darwin_artifacts == ''") }).toEqual({
        name,
        guarded: true,
      })
    expect(job("build-darwin").if ?? "").toContain("needs.operator-darwin.result == 'success'")
  })
})
