import { afterEach, describe, expect, test } from "bun:test"
import { spawnSync } from "node:child_process"
import { chmodSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { POSIX_WORKFLOW_ONLY } from "./fixtures/workflow-shell"

// Runs the publish job's own publish step exactly as shipped (it sources release_npm_publish) against a fake npm.
// #16572: a transparency-log 5xx is retried within a bound, a 409 keeps its fresh-signature retry, nothing is
// published without provenance, and any other error fails at once.

interface WorkflowStep {
  readonly name?: string
  readonly uses?: string
  readonly with?: Record<string, unknown>
  readonly run?: string
  readonly "continue-on-error"?: unknown
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null
}

function publishSteps(): WorkflowStep[] {
  const parsed: unknown = Bun.YAML.parse(
    readFileSync(new URL("../.github/workflows/publish-platform.yml", import.meta.url), "utf8"),
  )
  const jobs = isRecord(parsed) ? parsed.jobs : undefined
  const publish = isRecord(jobs) ? jobs.publish : undefined
  return isRecord(publish) && Array.isArray(publish.steps) ? publish.steps.filter(isRecord) : []
}

function stepRun(name: string): string {
  const step = publishSteps().find((candidate) => candidate.name === name)
  if (step === undefined || typeof step.run !== "string")
    throw new Error(`publish job has no runnable step named ${name}`)
  return step.run
}

const TLOG_409 = [
  "npm http fetch POST https://rekor.sigstore.dev/api/v1/log/entries attempt 2 failed with 409",
  "npm error code TLOG_CREATE_ENTRY_ERROR",
  "npm error error creating tlog entry - (409) an equivalent entry already exists in the transparency log",
].join("\n")
const TLOG_500 = [
  "npm error code TLOG_CREATE_ENTRY_ERROR",
  "npm error error creating tlog entry - (500) unexpected result from transparency log",
].join("\n")
const workspace = new URL("..", import.meta.url).pathname

const roots: string[] = []
afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true })
})

const PLATFORM = "linux-x64-musl-baseline"
const forPlatform = (text: string) => text.replaceAll("${{ matrix.platform }}", PLATFORM)

// The publish job's workspace as its own steps build it on a fresh runner (#16572 review): actions/checkout delivers
// exactly its sparse paths at this commit, actions/download-artifact delivers the binary archive, plain shell setup
// steps run as written. Steps that call GitHub or the registry and setup-node are not modelled.
function buildJobWorkspace(work: string): void {
  const steps = publishSteps()
  const publishIndex = steps.findIndex((step) => step.name === "Publish oh-my-opencode-${{ matrix.platform }}")
  if (publishIndex < 0) throw new Error("publish job has no platform publish step")
  for (const step of steps.slice(0, publishIndex)) {
    const uses = step.uses ?? ""
    if (uses.startsWith("actions/checkout")) {
      const sparse = String(step.with?.["sparse-checkout"] ?? "")
        .split("\n")
        .map((line) => line.trim())
        .filter(Boolean)
      if (sparse.length === 0)
        throw new Error("the publish job's checkout must be sparse, or it lands on the package directory")
      const archive = spawnSync("bash", ["-c", 'git archive HEAD -- "$@" | tar -x -C "$0"', work, ...sparse], {
        cwd: workspace,
        encoding: "utf8",
      })
      if (archive.status !== 0) throw new Error(`checkout of ${sparse.join(", ")} failed: ${archive.stderr}`)
    } else if (uses.startsWith("actions/download-artifact")) {
      const payload = mkdtempSync(join(tmpdir(), "npm-publish-payload-"))
      roots.push(payload)
      spawnSync("mkdir", ["-p", join(payload, "bin")])
      writeFileSync(join(payload, "bin", "omo"), "#!/bin/sh\n")
      writeFileSync(
        join(payload, "package.json"),
        JSON.stringify({ name: `oh-my-opencode-${PLATFORM}`, version: "9.9.9" }),
      )
      const tar = spawnSync("tar", ["-czf", join(work, `binary-${PLATFORM}.tar.gz`), "-C", payload, "."], {
        encoding: "utf8",
      })
      if (tar.status !== 0) throw new Error(`artifact archive failed: ${tar.stderr}`)
    } else if (step.name === "Extract artifact" && typeof step.run === "string") {
      const extract = spawnSync("bash", ["-eo", "pipefail", "-c", forPlatform(step.run)], {
        cwd: work,
        encoding: "utf8",
      })
      if (extract.status !== 0) throw new Error(`Extract artifact failed: ${extract.stderr}`)
    }
  }
}

function setup(outcomes: readonly ("tlog500" | "tlog409" | "other" | "ok")[], registryHasVersion = false) {
  const root = mkdtempSync(join(tmpdir(), "npm-publish-step-"))
  roots.push(root)
  const bin = join(root, "bin")
  const work = join(root, "work")
  spawnSync("mkdir", ["-p", bin, work])
  buildJobWorkspace(work)
  writeFileSync(join(root, "outcomes"), `${outcomes.join("\n")}\n`)
  writeFileSync(join(root, "calls"), "")
  const npm = join(bin, "npm")
  writeFileSync(
    npm,
    `#!/usr/bin/env bash
if [ "$1" = view ]; then ${registryHasVersion ? 'echo "9.9.9"' : "exit 1"}; exit 0; fi
echo "$* | provenance=\${NPM_CONFIG_PROVENANCE:-unset}" >> "${root}/calls"
outcome="$(head -n 1 "${root}/outcomes")"; sed -i.bak 1d "${root}/outcomes"
case "$outcome" in
  ok) echo "+ published"; exit 0;;
  tlog409) printf '%s\\n' ${JSON.stringify(TLOG_409)}; exit 1;;
  tlog500) printf '%s\\n' ${JSON.stringify(TLOG_500)}; exit 1;;
  *) echo "npm error code E403"; exit 1;;
esac
`,
  )
  chmodSync(npm, 0o755)
  const run = forPlatform(stepRun("Publish oh-my-opencode-${{ matrix.platform }}"))
  const publish = (distTag: string) =>
    spawnSync("bash", ["-eo", "pipefail", "-c", run], {
      cwd: work,
      env: {
        ...process.env,
        PATH: `${bin}:${process.env.PATH}`,
        GITHUB_WORKSPACE: work,
        DIST_TAG: distTag,
        RELEASE_NPM_PUBLISH_RETRY_DELAYS: "0 0 0",
      },
      encoding: "utf8",
    })
  const calls = () => readFileSync(join(root, "calls"), "utf8").trim().split("\n").filter(Boolean)
  return { publish, calls }
}

const SIGNED = "publish --access public --loglevel verbose --provenance --tag latest | provenance=true"

describe("platform publish step", () => {
  test.skipIf(POSIX_WORKFLOW_ONLY)(
    "#given npm publishes #when the step runs #then it publishes once with provenance and the dist tag",
    () => {
      const { publish, calls } = setup(["ok"])
      const result = publish("")
      expect(result.stderr).not.toContain("No such file or directory")
      expect(result.status).toBe(0)
      expect(calls()).toEqual([SIGNED])
    },
  )

  test.skipIf(POSIX_WORKFLOW_ONLY)(
    "#given a transparency-log 500 then success #when the step runs #then it publishes once more, signed, and exits 0",
    () => {
      const { publish, calls } = setup(["tlog500", "ok"])
      expect(publish("").status).toBe(0)
      expect(calls()).toEqual([SIGNED, SIGNED])
    },
  )

  test.skipIf(POSIX_WORKFLOW_ONLY)(
    "#given a persistent transparency-log 500 #when the step runs #then it fails after four tries with a named error",
    () => {
      const { publish, calls } = setup(["tlog500", "tlog500", "tlog500", "tlog500", "ok"])
      const result = publish("")
      expect(result.status).not.toBe(0)
      expect(calls()).toEqual([SIGNED, SIGNED, SIGNED, SIGNED])
      expect(result.stdout).toContain("the Sigstore transparency log refused the provenance entry on all 4 tries")
    },
  )

  test.skipIf(POSIX_WORKFLOW_ONLY)("#given a 403 #when the step runs #then it fails on the first try", () => {
    const { publish, calls } = setup(["other", "ok"])
    expect(publish("").status).not.toBe(0)
    expect(calls()).toEqual([SIGNED])
  })

  test.skipIf(POSIX_WORKFLOW_ONLY)(
    "#given Sigstore refuses a re-sent entry (TLOG 409) once #when the step runs #then it retries with a fresh signature and succeeds",
    () => {
      const { publish, calls } = setup(["tlog409", "ok"])
      expect(publish("").status).toBe(0)
      expect(calls()).toEqual([SIGNED, SIGNED])
    },
  )

  test.skipIf(POSIX_WORKFLOW_ONLY)(
    "#given every try hits the TLOG 409 #when the step runs #then it fails and never publishes without provenance",
    () => {
      const { publish, calls } = setup(["tlog409", "tlog409", "tlog409", "tlog409", "ok"])
      expect(publish("").status).not.toBe(0)
      expect(calls()).toEqual([SIGNED, SIGNED, SIGNED, SIGNED])
    },
  )

  test.skipIf(POSIX_WORKFLOW_ONLY)(
    "#given a transparency-log error but the version already reached the registry #when the step runs #then it succeeds without a second publish",
    () => {
      const { publish, calls } = setup(["tlog500"], true)
      expect(publish("").status).toBe(0)
      expect(calls()).toHaveLength(1)
    },
  )

  test("#given the platform publish step #when the workflow is read #then it may not continue on error and publishes only through release_npm_publish", () => {
    const step = publishSteps().find((candidate) => candidate.name === "Publish oh-my-opencode-${{ matrix.platform }}")
    expect(step?.["continue-on-error"]).toBeUndefined()
    expect(step?.run).toContain("release_npm_publish ")
    expect(step?.run).not.toMatch(/\bnpm publish\b/)
    expect(step?.run).not.toContain("provenance=false")
    expect(publishSteps().some((candidate) => candidate.name === "Write npm publish helper")).toBe(false)
  })

  // Release contract: the oh-my-openagent wrapper resolves its binary through the oh-my-opencode payload, so the
  // oh-my-openagent-<platform> family gets no new versions (old versions stay published).
  test("#given the publish job #when the workflow is read #then only the oh-my-opencode platform family is published", () => {
    const names = publishSteps().map((step) => step.name)
    expect(names.filter((name) => typeof name === "string" && name.startsWith("Publish "))).toEqual([
      "Publish oh-my-opencode-${{ matrix.platform }}",
    ])
  })
})
