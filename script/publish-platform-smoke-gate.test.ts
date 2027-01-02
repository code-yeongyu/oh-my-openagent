import { afterEach, describe, expect, test } from "bun:test"
import { spawnSync } from "node:child_process"
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { hermeticBashEnv, POSIX_WORKFLOW_ONLY } from "./fixtures/workflow-shell"

// Execute the full pack loop with local archive, registry and npm fixtures. Only release_pack may admit a payload.

interface WorkflowStep {
  readonly name?: string
  readonly run?: string
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null
}

function packStepRun(): string {
  const parsed: unknown = Bun.YAML.parse(
    readFileSync(new URL("../.github/workflows/publish-platform.yml", import.meta.url), "utf8"),
  )
  const jobs = isRecord(parsed) ? parsed.jobs : undefined
  const publish = isRecord(jobs) ? jobs["pack-platform"] : undefined
  const steps = isRecord(publish) && Array.isArray(publish.steps) ? publish.steps : []
  const step = steps.find(
    (candidate: WorkflowStep) => isRecord(candidate) && candidate.name === "Pack smoked platform packages",
  )
  if (!isRecord(step) || typeof step.run !== "string") {
    throw new Error("missing platform pack step")
  }
  return step.run
}

interface StepOutcome {
  readonly exitCode: number
  readonly output: string
}

function runStep(env: Record<string, string>, cwd: string): StepOutcome {
  const helper = join(cwd, ".github/scripts")
  mkdirSync(helper, { recursive: true })
  writeFileSync(
    join(helper, "release-npm-publish.sh"),
    [
      'curl() { printf "%s" "$REGISTRY_STATUS"; }',
      'tar() { test -f "$2" && cat "$2"; }',
      'unzip() { test -f "$2" && cat "$2"; }',
      'release_pack() { test -f package.json && echo "packed $1@$2"; }',
      'release_manifest() { mkdir "$RUNNER_TEMP/npm-upload"; }',
    ].join("\n"),
  )
  const result = spawnSync("bash", ["-eo", "pipefail", "-c", packStepRun()], {
    cwd,
    env: hermeticBashEnv(join(cwd, ".tmp"), {
      RUNNER_TEMP: join(cwd, ".tmp"),
      VERSION: "9.9.9",
      DRY_RUN: "false",
      REGISTRY_STATUS: "404",
      ARM64_SMOKE_RESULT: "success",
      DARWIN_SMOKE_RESULT: "success",
      DARWIN_ATTEST_RESULT: "success",
      OPERATOR_DARWIN: "",
      ...env,
    }),
    encoding: "utf8",
  })
  return { exitCode: result.status ?? -1, output: `${result.stdout}${result.stderr}` }
}

const scratchDirs: string[] = []
function scratchDir(...payloads: string[]): string {
  const dir = mkdtempSync(join(tmpdir(), "publish-gate-"))
  scratchDirs.push(dir)
  mkdirSync(join(dir, "payloads"))
  mkdirSync(join(dir, "signed"))
  writeFileSync(join(dir, "signed/omo-keychain.tar.gz"), "payload")
  for (const file of payloads) {
    const platform = file.replace(/^binary-/, "").replace(/\.(tar\.gz|zip)$/, "")
    const pkg = join(dir, "packages", "oh-my-opencode-" + platform)
    mkdirSync(join(pkg, "bin"), { recursive: true })
    writeFileSync(join(pkg, "bin/oh-my-opencode.js"), "payload")
    writeFileSync(join(pkg, "package.json"), "{}")
    const artifact = join(dir, "payloads", file.replace(/\.(tar\.gz|zip)$/, ""))
    mkdirSync(artifact)
    writeFileSync(join(artifact, file), "payload")
  }
  return dir
}
afterEach(() => {
  for (const dir of scratchDirs.splice(0)) rmSync(dir, { recursive: true, force: true })
})

describe.skipIf(POSIX_WORKFLOW_ONLY)("publish leg refuses a platform whose smoke did not pass", () => {
  test("#given the build leg's smoke failed so no payload was uploaded #when the publish leg checks its download #then it fails and names the reason", () => {
    const outcome = runStep({ PLATFORMS: "windows-x64" }, scratchDir())

    expect(outcome.exitCode).not.toBe(0)
    expect(outcome.output).toContain("windows-x64 is not published")
    expect(outcome.output).toContain("release-binary smoke did not pass")
  })

  test("#given a smoked unix payload was downloaded #when the publish leg checks it #then publishing proceeds", () => {
    const dir = scratchDir("binary-linux-x64.tar.gz")

    expect(runStep({ PLATFORMS: "linux-x64" }, dir).exitCode).toBe(0)
  })

  test("#given a smoked windows payload was downloaded #when the publish leg checks it #then publishing proceeds", () => {
    const dir = scratchDir("binary-windows-x64.zip")

    expect(runStep({ PLATFORMS: "windows-x64" }, dir).exitCode).toBe(0)
  })

  test("#given a different launcher in the smoke archive #then preparation fails before packing", () => {
    const dir = scratchDir("binary-linux-x64.tar.gz")
    writeFileSync(join(dir, "payloads/binary-linux-x64/binary-linux-x64.tar.gz"), "different")
    const outcome = runStep({ PLATFORMS: "linux-x64" }, dir)
    expect(outcome.exitCode).not.toBe(0)
    expect(outcome.output).not.toContain("packed ")
  })

  test("#given only another platform's payload is present #when this platform's publish leg checks #then it still refuses", () => {
    const dir = scratchDir("binary-linux-x64.tar.gz")
    writeFileSync(join(dir, "payloads/binary-linux-x64/binary-linux-x64-baseline.tar.gz"), "wrong artifact")

    expect(runStep({ PLATFORMS: "linux-x64-baseline" }, dir).exitCode).not.toBe(0)
  })
})

describe.skipIf(POSIX_WORKFLOW_ONLY)("arm64 publish legs wait on the linux-arm64 smoke", () => {
  test("#given the linux-arm64 smoke failed #when an arm64 leg publishes #then it refuses and reports the smoke result", () => {
    const outcome = runStep(
      { PLATFORMS: "linux-arm64", ARM64_SMOKE_RESULT: "failure" },
      scratchDir("binary-linux-arm64.tar.gz"),
    )

    expect(outcome.exitCode).not.toBe(0)
    expect(outcome.output).toContain("linux-arm64 is not published")
    expect(outcome.output).toContain("'failure'")
  })

  test("#given the linux-arm64 smoke was skipped #when the musl arm64 leg publishes #then it refuses", () => {
    const outcome = runStep(
      { PLATFORMS: "linux-arm64-musl", ARM64_SMOKE_RESULT: "skipped" },
      scratchDir("binary-linux-arm64-musl.tar.gz"),
    )

    expect(outcome.exitCode).not.toBe(0)
  })

  test("#given the linux-arm64 smoke passed #when an arm64 leg publishes #then it proceeds", () => {
    expect(
      runStep({ PLATFORMS: "linux-arm64", ARM64_SMOKE_RESULT: "success" }, scratchDir("binary-linux-arm64.tar.gz"))
        .exitCode,
    ).toBe(0)
  })

  test("#given the linux-arm64 smoke failed #when a non-arm64 leg publishes #then that leg is unaffected", () => {
    expect(
      runStep({ PLATFORMS: "windows-x64", ARM64_SMOKE_RESULT: "failure" }, scratchDir("binary-windows-x64.zip"))
        .exitCode,
    ).toBe(0)
  })

  test("#given one failed smoke #when other platforms passed #then the manifest only receives healthy packages and the job fails", () => {
    const dir = scratchDir("binary-linux-arm64.tar.gz", "binary-windows-x64.zip", "binary-darwin-arm64.tar.gz")
    const outcome = runStep(
      {
        PLATFORMS: "darwin-arm64 windows-x64 linux-arm64",
        DARWIN_SMOKE_RESULT: "skipped",
        ARM64_SMOKE_RESULT: "failure",
      },
      dir,
    )
    expect(outcome.exitCode).not.toBe(0)
    expect(outcome.output).toContain("darwin-arm64 is not published")
    expect(outcome.output).toContain("linux-arm64 is not published")
    expect(outcome.output.match(/^packed .+$/gm)).toEqual(["packed oh-my-opencode-windows-x64@9.9.9"])
  })

  test.each(["failure", "skipped", "cancelled", ""])(
    "#given Darwin attestation result %j #then even smoked Darwin packages stay out of a partial upload",
    (result) => {
      const outcome = runStep(
        { PLATFORMS: "darwin-arm64 linux-x64", DARWIN_ATTEST_RESULT: result },
        scratchDir("binary-darwin-arm64.tar.gz", "binary-linux-x64.tar.gz"),
      )
      expect(outcome.exitCode).not.toBe(0)
      expect(outcome.output).toContain("darwin-arm64 is not published")
      expect(outcome.output.match(/^packed .+$/gm)).toEqual(["packed oh-my-opencode-linux-x64@9.9.9"])
    },
  )

  test("#given verified operator artifacts #when darwin-smoke is skipped #then the darwin package enters the manifest", () => {
    const dir = scratchDir("binary-darwin-arm64.tar.gz")
    const outcome = runStep(
      {
        PLATFORMS: "darwin-arm64",
        OPERATOR_DARWIN: "v9.9.9",
        DARWIN_SMOKE_RESULT: "skipped",
        DARWIN_ATTEST_RESULT: "skipped",
      },
      dir,
    )
    expect(outcome.exitCode).toBe(0)
    expect(outcome.output).toContain("packed oh-my-opencode-darwin-arm64@9.9.9")
  })

  test("#given a live package #when repeating a release #then only a dry run packs it again", () => {
    const env = { PLATFORMS: "linux-x64", REGISTRY_STATUS: "200" }
    const live = runStep(env, scratchDir())
    expect(live.exitCode).toBe(0)
    expect(live.output).toContain("already published")
    expect(live.output).not.toContain("packed ")
    const dry = runStep({ ...env, DRY_RUN: "true" }, scratchDir("binary-linux-x64.tar.gz"))
    expect(dry.exitCode).toBe(0)
    expect(dry.output).toContain("packed oh-my-opencode-linux-x64@9.9.9")
  })

  test("#given an inconclusive registry response #when packing #then fail before handing off the package", () => {
    const result = runStep({ PLATFORMS: "linux-x64", REGISTRY_STATUS: "503" }, scratchDir("binary-linux-x64.tar.gz"))
    expect(result.exitCode).not.toBe(0)
    expect(result.output).toContain("HTTP 503")
    expect(result.output).not.toContain("packed ")
  })
})
