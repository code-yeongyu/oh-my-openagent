import { afterEach, describe, expect, test } from "bun:test"
import { spawnSync } from "node:child_process"
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { z } from "zod"
import { POSIX_WORKFLOW_ONLY } from "./fixtures/workflow-shell"

// Runs the publish job's own publish step exactly as shipped (it sources release_npm_publish) against a fake npm.
// #16572: a transparency-log 5xx is retried within a bound, a 409 keeps its fresh-signature retry, nothing is
// published without provenance, and any other error fails at once.

const stepSchema = z.object({
  name: z.string().optional(),
  env: z.record(z.string(), z.string()).optional(),
  uses: z.string().optional(),
  with: z.record(z.string(), z.unknown()).optional(),
  run: z.string().optional(),
  "continue-on-error": z.unknown().optional(),
})
const publishJob = z
  .object({
    jobs: z.object({
      publish: z.object({
        strategy: z.object({ matrix: z.object({ platform: z.array(z.string()) }) }),
        steps: z.array(stepSchema),
      }),
    }),
  })
  .parse(Bun.YAML.parse(readFileSync(new URL("../.github/workflows/publish-platform.yml", import.meta.url), "utf8")))
  .jobs.publish

function stepRun(name: string): string {
  const step = publishJob.steps.find((candidate) => candidate.name === name)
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
const matrixPlatform = `\${{ matrix.platform }}`
const publishName = "Publish oh-my-opencode-" + matrixPlatform

// The publish job's workspace as its own steps build it on a fresh runner (#16572 review): actions/checkout delivers
// exactly its sparse paths at this commit, actions/download-artifact delivers the binary archive, plain shell setup
// steps run as written. Steps that call GitHub or the registry and setup-node are not modelled.
function buildJobWorkspace(work: string, platform = PLATFORM): void {
  const render = (text: string) => text.replaceAll(matrixPlatform, platform)
  const steps = publishJob.steps
  const publishIndex = steps.findIndex((step) => step.name === publishName)
  if (publishIndex < 0) throw new Error("publish job has no platform publish step")
  for (const step of steps.slice(0, publishIndex)) {
    const uses = step.uses ?? ""
    if (uses.startsWith("actions/checkout")) {
      expect(step.with?.ref).toBe(`\${{ inputs.prepared_release_sha || github.sha }}`)
      expect(step.with?.["persist-credentials"]).toBe(false)
      expect(step.with?.["sparse-checkout-cone-mode"]).toBe(false)
      const sparse = render(String(step.with?.["sparse-checkout"] ?? ""))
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
      const destination = join(work, String(step.with?.path ?? "."))
      mkdirSync(destination, { recursive: true })
      mkdirSync(join(payload, "bin"))
      writeFileSync(join(payload, "bin", "oh-my-opencode.js"), "#!/bin/sh\n")
      writeFileSync(join(payload, "package.json"), JSON.stringify({ name: "archive-only", version: "0.0.1" }))
      writeFileSync(join(payload, "extra"), "outside bin")
      const windows = platform.startsWith("windows-")
      const archive = join(destination, `binary-${platform}.${windows ? "zip" : "tar.gz"}`)
      const result = spawnSync(
        windows ? "zip" : "tar",
        [...(windows ? ["-qr"] : ["-czf"]), archive, "bin/", "package.json", "extra"],
        { cwd: payload, encoding: "utf8" },
      )
      if (result.status !== 0) throw new Error(`artifact archive failed: ${result.stderr}`)
    } else if (step.name === "Extract artifact" && typeof step.run === "string") {
      const extract = spawnSync("bash", ["-eo", "pipefail", "-c", render(step.run)], {
        cwd: work,
        env: { ...process.env, VERSION: "9.9.9", PLATFORM: platform },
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
  const run = stepRun(publishName).replaceAll(matrixPlatform, PLATFORM)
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

const SIGNED = "publish --ignore-scripts --access public --loglevel verbose --provenance --tag latest | provenance=true"

describe("platform publish step", () => {
  test("#then all twelve platform packages ship bin without pack or publish hooks", () => {
    const platforms = publishJob.strategy.matrix.platform
    expect(platforms).toHaveLength(12)
    expect(new Set(platforms).size).toBe(12)
    for (const platform of platforms) {
      const manifest = JSON.parse(
        readFileSync(new URL(`../packages/oh-my-opencode-${platform}/package.json`, import.meta.url), "utf8"),
      )
      expect(manifest.name).toBe("oh-my-opencode-" + platform)
      expect(manifest.files).toEqual(["bin"])
      expect(
        Object.keys(manifest.scripts ?? {}).filter((name) =>
          /^(?:prepublishOnly|(?:pre|post)?(?:pack|prepare|publish))$/.test(name),
        ),
      ).toEqual([])
    }
  })
  describe.skipIf(POSIX_WORKFLOW_ONLY)("assemble the npm package", () => {
    test.each([PLATFORM, "windows-arm64"])(
      "#given a %s archive #then only bin comes from it and the release checkout supplies the manifest",
      (platform) => {
        const work = mkdtempSync(join(tmpdir(), "publish-manifest-"))
        roots.push(work)
        buildJobWorkspace(work, platform)
        const dir = join("packages", "oh-my-opencode-" + platform)
        const expected = JSON.parse(readFileSync(join(workspace, dir, "package.json"), "utf8"))
        expect(JSON.parse(readFileSync(join(work, dir, "package.json"), "utf8"))).toEqual({
          ...expected,
          version: "9.9.9",
        })
        expect(readFileSync(join(work, dir, "bin", "oh-my-opencode.js"), "utf8")).toBe("#!/bin/sh\n")
        expect(existsSync(join(work, dir, "extra"))).toBe(false)
        expect(publishJob.steps.find((step) => step.name === "Extract artifact")?.env?.VERSION).toBe(
          `\${{ steps.validate.outputs.version }}`,
        )
      },
    )
  })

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
    const step = publishJob.steps.find((candidate) => candidate.name === publishName)
    expect(step?.["continue-on-error"]).toBeUndefined()
    expect(step?.run).toContain("release_npm_publish ")
    expect(step?.run).not.toMatch(/\bnpm publish\b/)
    expect(step?.run).not.toContain("provenance=false")
    expect(publishJob.steps.some((candidate) => candidate.name === "Write npm publish helper")).toBe(false)
  })

  // Release contract: the oh-my-openagent wrapper resolves its binary through the oh-my-opencode payload, so the
  // oh-my-openagent-<platform> family gets no new versions (old versions stay published).
  test("#given the publish job #when the workflow is read #then only the oh-my-opencode platform family is published", () => {
    const names = publishJob.steps.map((step) => step.name)
    expect(names.filter((name) => typeof name === "string" && name.startsWith("Publish "))).toEqual([publishName])
  })
})
