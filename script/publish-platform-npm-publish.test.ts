import { afterAll, afterEach, describe, expect, test } from "bun:test"
import { spawnSync } from "node:child_process"
import {
  chmodSync,
  copyFileSync,
  cpSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { fileURLToPath } from "node:url"
import { hermeticBashEnv, POSIX_WORKFLOW_ONLY } from "./fixtures/workflow-shell"

// Runs the publish job's own publish step exactly as shipped (it sources release_npm_publish) against a fake npm.
// #16572: a transparency-log 5xx is retried within a bound, a 409 keeps its fresh-signature retry, nothing is
// published without provenance, and any other error fails at once.

interface WorkflowStep {
  readonly name?: string
  readonly uses?: string
  readonly env?: Record<string, string>
  readonly with?: Record<string, unknown>
  readonly run?: string
  readonly "continue-on-error"?: unknown
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null
}

function publishSteps(job = "publish"): WorkflowStep[] {
  const parsed: unknown = Bun.YAML.parse(
    readFileSync(new URL("../.github/workflows/publish-platform.yml", import.meta.url), "utf8"),
  )
  const jobs = isRecord(parsed) ? parsed.jobs : undefined
  const publish = isRecord(jobs) ? jobs[job] : undefined
  return isRecord(publish) && Array.isArray(publish.steps) ? publish.steps.filter(isRecord) : []
}

function stepRun(job: string, name: string): string {
  const step = publishSteps(job).find((candidate) => candidate.name === name)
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
const workspace = fileURLToPath(new URL("..", import.meta.url))

const roots: string[] = []
afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true })
})

const PLATFORM = "linux-x64-musl-baseline"
const PUBLISH = "Publish oh-my-opencode platform packages"
const helper = ".github/scripts/release-npm-publish.sh"
const VERSION = "9.9.9"

function fixtureEnv(root: string) {
  return hermeticBashEnv(join(root, "temp"), {
    HOME: root,
    PATH: `${root}/bin:${process.env.PATH}`,
    npm_config_offline: "true",
    RUNNER_TEMP: join(root, "temp"),
    GITHUB_OUTPUT: join(root, "output"),
    VERSION,
  })
}

function prepareFixture(root: string, published = false, platform = PLATFORM) {
  const dir = join(root, "prepare")
  const payload = join(dir, "payload")
  const download = publishSteps("pack-platform").find((step) => step.uses?.startsWith("actions/download-artifact"))
  const checkout = publishSteps("pack-platform").find((step) => step.uses?.startsWith("actions/checkout"))
  expect(checkout?.with?.["sparse-checkout"]).toBe(
    [
      helper,
      "script/build-binaries.ts",
      "packages/oh-my-opencode-*/package.json",
      "packages/oh-my-opencode-*/bin/.gitkeep",
      "",
    ].join("\n"),
  )
  expect(download?.with).toMatchObject({ pattern: "binary-*", "merge-multiple": false, path: "payloads" })
  mkdirSync(join(dir, ".github/scripts"), { recursive: true })
  copyFileSync(join(workspace, helper), join(dir, helper))
  const archive = join(dir, "payloads", `binary-${platform}`)
  mkdirSync(archive, { recursive: true })
  mkdirSync(join(payload, "bin"), { recursive: true })
  writeFileSync(join(payload, "bin", "oh-my-opencode.js"), "#!/usr/bin/env node\n")
  writeFileSync(join(payload, "package.json"), JSON.stringify({ name: `oh-my-opencode-${platform}`, version: VERSION }))
  const checkoutDir = join(dir, "packages", "oh-my-opencode-" + platform)
  cpSync(payload, checkoutDir, { recursive: true })
  writeFileSync(join(payload, "package.json"), JSON.stringify({ name: "archive-only" }))
  writeFileSync(join(payload, "extra"), "archive-only")
  writeFileSync(join(payload, "bin", "extra"), "archive-only")
  const contents = ["bin", "package.json", "extra"]
  const tar = platform.startsWith("windows-")
    ? spawnSync("zip", ["-qr", join(archive, `binary-${platform}.zip`), ...contents], {
        cwd: payload,
        encoding: "utf8",
      })
    : spawnSync("tar", ["-czf", join(archive, `binary-${platform}.tar.gz`), "-C", payload, ...contents], {
        encoding: "utf8",
      })
  if (tar.status !== 0) throw new Error(`artifact archive failed: ${tar.stderr}`)
  const pack = stepRun("pack-platform", "Pack smoked platform packages")
  const result = spawnSync("bash", ["-eo", "pipefail", "-c", pack], {
    cwd: dir,
    env: {
      ...fixtureEnv(root),
      DRY_RUN: String(!published),
      PLATFORMS: platform,
      DARWIN_SMOKE_RESULT: "success",
      ARM64_SMOKE_RESULT: "success",
      OPERATOR_DARWIN: "",
    },
    encoding: "utf8",
  })
  if (result.status !== 0) throw new Error(`pack failed: ${result.stdout}${result.stderr}`)
  return {
    artifact: join(dir, "platform-upload"),
    manifest: readFileSync(join(root, "output"), "utf8")
      .trim()
      .replace(/^manifest=/, ""),
  }
}

// A real npm pack runs once offline. The hosted step receives a fresh copy and only a fake npm.
let fixture: ReturnType<typeof prepareFixture> | undefined
let fixtureRoot: string | undefined
if (!POSIX_WORKFLOW_ONLY) {
  afterAll(() => {
    if (fixtureRoot) rmSync(fixtureRoot, { recursive: true, force: true })
  })
}

function scratchRoot() {
  const root = mkdtempSync(join(tmpdir(), "npm-publish-step-"))
  const bin = join(root, "bin")
  mkdirSync(bin)
  writeFileSync(join(bin, "curl"), "#!/bin/sh\necho 200\n", { mode: 0o755 })
  if (spawnSync("bash", ["-c", "command -v sha256sum"]).status !== 0)
    writeFileSync(join(bin, "sha256sum"), '#!/bin/sh\nexec shasum -a 256 "$@"\n', { mode: 0o755 })
  return root
}

function setup(
  outcomes: readonly ("tlog500" | "tlog409" | "other" | "ok")[],
  registryHasVersion = false,
  published = false,
) {
  const root = scratchRoot()
  roots.push(root)
  const bin = join(root, "bin")
  const work = join(root, "work")
  if (!fixture) {
    fixtureRoot = scratchRoot()
    fixture = prepareFixture(fixtureRoot)
  }
  const input = published ? prepareFixture(root, true) : fixture
  const download = publishSteps().find((step) => step.uses?.startsWith("actions/download-artifact"))
  expect(download?.with).toMatchObject({ name: "npm-platform-upload", path: "./upload" })
  cpSync(input.artifact, join(work, "upload"), { recursive: true })
  writeFileSync(join(root, "outcomes"), `${outcomes.join("\n")}\n`)
  writeFileSync(join(root, "calls"), "")
  writeFileSync(
    join(bin, "curl"),
    `#!/usr/bin/env bash
[[ "$*" == *"Cache-Control: no-cache"* && "$*" == *"/oh-my-opencode-"*"/${VERSION}" ]] || exit 1
while [ "$1" != -o ]; do shift; done
out=$2
url=\${!#}
name=$(basename "$(dirname "$url")")
if [[ "$name" == oh-my-opencode-${PLATFORM} && "${published}" == false ]]; then
  echo lookup >> "${root}/lookups"
  if [ "${registryHasVersion}" != true ] || [ ! -s "${root}/calls" ]; then echo 404; exit 0; fi
fi
printf '{"name":"%s","version":"${VERSION}","dist":{"integrity":"sha512-${Buffer.alloc(64).toString("base64")}"}}' "$name" > "$out"
echo 200
`,
    { mode: 0o755 },
  )
  const npm = join(bin, "npm")
  writeFileSync(
    npm,
    `#!/usr/bin/env bash
if [ "$1" = --version ]; then echo 11.18.0; exit 0; fi
if [ "$1" = view ]; then
  [ "$2" = "oh-my-opencode-${PLATFORM}@${VERSION}" ] && [ "$3" = version ] || exit 1
  if [ "${registryHasVersion}" = true ] && [ -s "${root}/calls" ]; then echo "${VERSION}"; exit 0; fi
  exit 1
fi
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
  const publish = (distTag: string, dry = false, manifest = input.manifest) =>
    spawnSync(
      "bash",
      [
        "-eo",
        "pipefail",
        "-c",
        dry
          ? stepRun("verify-platform-upload", "Verify platform packages without publishing")
          : stepRun("publish", PUBLISH),
      ],
      {
        cwd: work,
        env: {
          ...fixtureEnv(root),
          MANIFEST: manifest,
          UPLOAD_GROUP: "platform",
          DIST_TAG: distTag,
          RELEASE_NPM_PUBLISH_RETRY_DELAYS: "0 0 0",
        },
        encoding: "utf8",
      },
    )
  const calls = () => readFileSync(join(root, "calls"), "utf8").trim().split("\n").filter(Boolean)
  return { publish, calls, lookups: () => readFileSync(join(root, "lookups"), "utf8").trim().split("\n") }
}

const SIGNED = `publish --ignore-scripts --access public --provenance --tag latest ./oh-my-opencode-${PLATFORM}-${VERSION}.tgz | provenance=true`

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
      const { publish, calls, lookups } = setup(["tlog500", "ok"])
      expect(publish("").status).toBe(0)
      expect(calls()).toEqual([SIGNED, SIGNED])
      expect(lookups()).toHaveLength(2)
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

  test.skipIf(POSIX_WORKFLOW_ONLY)("#given a dry run #when the artifact is verified #then no upload occurs", () => {
    const { publish, calls } = setup([])
    const result = publish("beta", true)
    expect(result.status, result.stderr).toBe(0)
    expect(result.stdout).toContain("Verified 1 package(s) in platform")
    expect(calls()).toEqual([])
  })

  test.skipIf(POSIX_WORKFLOW_ONLY)(
    "#given a missing or mismatched job output #then neither verification nor upload accepts the artifact",
    () => {
      const { publish, calls } = setup(["ok"])
      for (const dry of [false, true]) {
        const missing = publish("beta", dry, "")
        expect(missing.status).not.toBe(0)
        expect(missing.stderr).toContain("Missing checksum output")
        const mismatch = publish("beta", dry, Buffer.from("wrong digest").toString("base64"))
        expect(mismatch.status).not.toBe(0)
      }
      expect(calls()).toEqual([])
    },
  )

  test.skipIf(POSIX_WORKFLOW_ONLY)("#given an all-published rerun #then a verified empty handoff succeeds", () => {
    const { publish, calls } = setup([], false, true)
    const result = publish("beta")
    expect(result.status, result.stderr).toBe(0)
    expect(result.stdout).toContain("Verified 0 package(s) in platform")
    expect(calls()).toEqual([])
  })

  test.skipIf(POSIX_WORKFLOW_ONLY)(
    "#given an artifact reused for a partial rerun #then the original dist tag is preserved and the upload occurs only once",
    () => {
      const { publish, calls } = setup(["ok"], true)
      expect(publish("beta").status).toBe(0)
      expect(publish("beta").status).toBe(0)
      expect(calls()).toEqual([SIGNED.replace("--tag latest", "--tag beta")])
    },
  )

  test("#given the platform publish step #when the workflow is read #then it may not continue on error and publishes only through release_npm_publish", () => {
    const step = publishSteps().find((candidate) => candidate.name === PUBLISH)
    expect(step?.["continue-on-error"]).toBeUndefined()
    expect(step?.run).toContain("release_npm_publish ")
    expect(step?.run).toContain("release_prepare_upload")
    expect(readFileSync(join(workspace, helper), "utf8")).toContain(
      "set -- --ignore-scripts --access public --provenance",
    )
    expect(step?.env?.UPLOAD_GROUP).toBe("platform")
    expect(step?.env?.MANIFEST).toBe(`\${{ needs.pack-platform.outputs.manifest }}`)
    expect(publishSteps().some((candidate) => candidate.uses?.startsWith("actions/checkout"))).toBe(false)
    expect(step?.run).not.toMatch(/\bnpm publish\b/)
    expect(step?.run).not.toContain("provenance=false")
    expect(publishSteps().some((candidate) => candidate.name === "Write npm publish helper")).toBe(false)
  })

  // Release contract: the oh-my-openagent wrapper resolves its binary through the oh-my-opencode payload, so the
  // oh-my-openagent-<platform> family gets no new versions (old versions stay published).
  test("#given the publish job #when the workflow is read #then only the oh-my-opencode platform family is published", () => {
    const names = publishSteps().map((step) => step.name)
    expect(names.filter((name) => typeof name === "string" && name.startsWith("Publish "))).toEqual([PUBLISH])
  })
})

test.skipIf(POSIX_WORKFLOW_ONLY).each([PLATFORM, "windows-arm64"])(
  "#given a %s archive with a foreign manifest and extra files #then the package holds only the checkout's files",
  (platform) => {
    const root = scratchRoot()
    roots.push(root)
    const { artifact } = prepareFixture(root, false, platform)
    const tarball = readdirSync(artifact).find((name) => name.endsWith(".tgz")) ?? ""
    const read = (...args: string[]) => spawnSync("tar", [...args], { cwd: artifact, encoding: "utf8" }).stdout
    expect(read("-tzf", tarball).trim().split("\n").sort()).toEqual([
      "package/bin/oh-my-opencode.js",
      "package/package.json",
    ])
    expect(JSON.parse(read("-xOzf", tarball, "package/package.json"))).toMatchObject({
      name: "oh-my-opencode-" + platform,
      version: VERSION,
    })
  },
)

test("all twelve platform packages ship only bin, without pack or publish hooks", () => {
  const workflow = readFileSync(new URL("../.github/workflows/publish-platform.yml", import.meta.url), "utf8")
  const platforms = /^ +PLATFORMS: (.+)$/m.exec(workflow)?.[1]?.split(" ") ?? []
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
        /^(?:prepublishOnly|(?:pre|post)?(?:pack|prepare|publish|install))$/.test(name),
      ),
    ).toEqual([])
  }
})

test("every file a release hands on is kept for seven days, so that failed jobs can be run again", () => {
  for (const name of ["publish", "publish-platform"]) {
    const text = readFileSync(new URL("../.github/workflows/" + name + ".yml", import.meta.url), "utf8")
    const { jobs } = Bun.YAML.parse(text) as {
      jobs: Record<string, { steps?: { uses?: string; with?: Record<string, unknown> }[] }>
    }
    const uploads = Object.values(jobs)
      .flatMap((job) => job.steps ?? [])
      .filter((step) => step.uses?.startsWith("actions/upload-artifact@"))
    expect(uploads.length).toBeGreaterThan(0)
    expect(uploads.filter((step) => step.with?.["retention-days"] !== 7).map((step) => step.with?.name)).toEqual([])
  }
})
