/// <reference types="bun-types" />

import { afterEach, describe, expect, test } from "bun:test"
import { spawnSync } from "node:child_process"
import { createHash } from "node:crypto"
import { copyFileSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { fileURLToPath } from "node:url"
import { evaluate } from "../test-support/github-expression"
import { removeTreeSync } from "../test-support/remove-tree"
import { hermeticBashEnv, POSIX_WORKFLOW_ONLY, runWorkflowBash } from "./fixtures/workflow-shell"

/**
 * Release contract: publish.yml's npm publish steps go through release_npm_publish, which retries a Sigstore
 * transparency-log failure with provenance kept and fails every other error at once (5.1.106, run 48747608358).
 */

const script = fileURLToPath(new URL("../.github/scripts/release-npm-publish.sh", import.meta.url))
const workflow = readFileSync(new URL("../.github/workflows/publish.yml", import.meta.url), "utf8")

const TLOG_500 =
  "npm error code TLOG_CREATE_ENTRY_ERROR\\nnpm error error creating tlog entry - (500) unexpected result from transparency log"

const roots: string[] = []
afterEach(() => {
  for (const root of roots.splice(0)) removeTreeSync(root, { maxRetries: 10, retryDelay: 200 })
})

/** Runs release_npm_publish with an npm stub that answers each `npm publish` with the next scripted outcome. */
function publish(outcomes: readonly string[], registry = "") {
  const root = mkdtempSync(join(tmpdir(), "release-npm-publish-"))
  roots.push(root)
  writeFileSync(join(root, "package.json"), JSON.stringify({ name: "omo-ai", version: "5.1.106" }))
  writeFileSync(join(root, "outcomes"), outcomes.join("\n") + "\n")
  writeFileSync(join(root, "calls"), "")
  const step = join(root, "step.sh")
  writeFileSync(
    step,
    `npm() {
  case "$1" in
    publish)
      printf '%s\\n' "$*" >> calls
      outcome="$(sed -n "$(($(wc -l < calls)))p" outcomes)"
      [ "$outcome" = ok ] && return 0
      if [ "$outcome" = tlog ]; then printf '${TLOG_500}\\n' >&2; return 1; fi
      printf 'npm error code E403\\n' >&2; return 1 ;;
    view) printf '%s' "$REGISTRY" ;;
  esac
}
source "${script}"
release_npm_publish --ignore-scripts --access public --provenance --tag latest
`,
  )
  const result = runWorkflowBash(root, step, {
    cwd: root,
    encoding: "utf8",
    timeout: 20_000,
    env: hermeticBashEnv(join(root, "tmp"), { RELEASE_NPM_PUBLISH_RETRY_DELAYS: "0 0", REGISTRY: registry }),
  })
  const calls = readFileSync(join(root, "calls"), "utf8").split("\n").filter(Boolean)
  return { status: result.status ?? -1, calls, text: `${result.stdout}${result.stderr}` }
}

describe("publish.yml npm publish steps", () => {
  test("#then every npm publish in publish.yml goes through release_npm_publish", () => {
    const direct = workflow.split("\n").filter((line) => /^\s+(run: )?npm publish\b/.test(line))
    expect(direct).toEqual([])
    expect(workflow.match(/release_npm_publish /g)?.length ?? 0).toBeGreaterThanOrEqual(4)
    expect(readFileSync(script, "utf8")).toContain("set -- --ignore-scripts --access public --provenance")
  })
})

describe.skipIf(POSIX_WORKFLOW_ONLY)("release_npm_publish", () => {
  test("#given npm publishes #when publishing #then it publishes once", () => {
    const result = publish(["ok"])
    expect(result.status, result.text).toBe(0)
    expect(result.calls).toHaveLength(1)
  })

  test("#given the transparency log fails twice #when publishing #then the third attempt publishes with provenance", () => {
    const result = publish(["tlog", "tlog", "ok"])
    expect(result.status, result.text).toBe(0)
    expect(result.calls).toHaveLength(3)
    for (const call of result.calls) expect(call).toContain("--provenance")
  })

  test("#given the transparency log keeps failing #when the retries run out #then it fails", () => {
    const result = publish(["tlog", "tlog", "tlog"])
    expect(result.status).not.toBe(0)
    expect(result.calls).toHaveLength(3)
  })

  test("#given an error that is not the transparency log #when publishing #then it fails without a retry", () => {
    const result = publish(["denied", "ok"])
    expect(result.status).not.toBe(0)
    expect(result.calls).toHaveLength(1)
  })

  test("#given the registry already serves the version after an error #when publishing #then it counts as published", () => {
    const result = publish(["tlog", "ok"], "5.1.106")
    expect(result.status, result.text).toBe(0)
    expect(result.calls).toHaveLength(1)
  })
})

type ReleaseJob = {
  "runs-on": string
  outputs?: Record<string, string>
  if?: string
  needs?: string[]
  permissions: Record<string, string>
  steps: { name?: string; id?: string; if?: string; uses?: string; run?: string; env?: Record<string, string> }[]
}

const jobs = (Bun.YAML.parse(workflow) as { jobs: Record<string, ReleaseJob> }).jobs
const digest = createHash("sha256").update(readFileSync(script)).digest("hex")
const upload = (name: string) => jobs["publish-" + name].steps.find((step) => step.env?.UPLOAD_GROUP === name)

describe("release npm handoffs", () => {
  test.each(["main", "wrapper"])(
    "#then the hosted %s uploader accepts only the pinned helper and producer manifest",
    (group) => {
      const job = jobs["publish-" + group]
      expect(job.if).toContain("inputs.dry_run != true")
      expect(job.if).toContain("needs.pack-main.result == 'success'")
      expect(job.if).toContain("needs." + (group === "wrapper" ? "wrapper" : "platform") + "-ready.result == 'success'")
      expect(job.permissions).toEqual({ "id-token": "write" })
      expect(job.steps.flatMap((step) => (step.uses ? [step.uses.split("@")[0]] : []))).toEqual([
        "actions/setup-node",
        "actions/download-artifact",
      ])
      expect(upload(group)?.env?.MANIFEST).toBe(
        group === "main"
          ? `\${{ needs.pack-main.outputs.manifest || needs.pack-main-early.outputs.manifest }}`
          : `\${{ needs.pack-main.outputs.wrapper_manifest || needs.pack-main-early.outputs.wrapper_manifest }}`,
      )
      expect(upload(group)?.run?.trim().split("\n")).toEqual([
        "set -euo pipefail",
        "echo '" + digest + "  upload/release-npm-publish.sh' | sha256sum -c -",
        "source 'upload/release-npm-publish.sh'",
        "release_prepare_upload",
        ...(group === "main"
          ? [
              `release_npm_publish --packed oh-my-opencode "$VERSION" "\${DIST_TAG:-latest}"`,
              `release_npm_publish --packed lazycodex-ai "$VERSION" "\${DIST_TAG:-latest}"`,
              'release_npm_publish --packed omo-ai "$OMO_AI_VERSION" "$OMO_AI_DIST_TAG"',
            ]
          : [`release_npm_publish --packed oh-my-openagent "$VERSION" "\${DIST_TAG:-latest}"`]),
        "release_finish_upload",
      ])
    },
  )

  test("#then every upload group reaches one hosted integrity check after registry propagation", () => {
    const platform = Bun.YAML.parse(
      readFileSync(new URL("../.github/workflows/publish-platform.yml", import.meta.url), "utf8"),
    ) as {
      jobs: Record<string, ReleaseJob>
      on: { workflow_call: { outputs: { integrity: { value: string } } } }
    }
    expect(platform.on.workflow_call.outputs.integrity.value).toBe(`\${{ jobs.publish.outputs.integrity }}`)
    for (const uploader of [jobs["publish-main"], jobs["publish-wrapper"], platform.jobs.publish]) {
      expect(uploader.outputs?.integrity).toBe(`\${{ steps.upload.outputs.integrity }}`)
      expect(uploader.steps.find((step) => step.id === "upload")?.run).toContain("release_prepare_upload")
    }
    for (const [channel, name] of [
      ["beta", "beta-alert"],
      ["stable", "land-release-state"],
    ]) {
      const job = jobs[name]
      const step = job.steps.find((candidate) => candidate.id === "readback")
      expect(job["runs-on"]).toBe("ubuntu-24.04")
      expect(job.needs).toEqual(expect.arrayContaining(["publish-main", "publish-wrapper", "publish-platform"]))
      expect(step?.run).toContain(digest)
      expect(step?.run).toContain("release_readback")
      const needs = {
        "registry-wait": { result: "failure" },
        "publish-main": { outputs: { integrity: "main" } },
        "publish-wrapper": { outputs: { integrity: "wrapper" } },
        "publish-platform": { outputs: { integrity: "platform" } },
      }
      const context = { github: { job: name }, inputs: { channel, prepared_release_sha: "abc" }, needs }
      expect(evaluate(step?.if, context)).toBe(true)
      expect(evaluate(step?.env?.MAIN_INTEGRITY, context)).toBe("main")
      expect(evaluate(step?.env?.PLATFORM_INTEGRITY, context)).toBe("platform")
      expect(evaluate(step?.env?.WRAPPER_INTEGRITY, context)).toBe("wrapper")
      expect(evaluate(step?.env?.PLATFORM_INTEGRITY, { ...context, inputs: { skip_platform: true } })).toBe("[]")
      if (name === "land-release-state")
        expect(evaluate(step?.if, { ...context, inputs: { channel: "beta", prepared_release_sha: "abc" } })).toBe(false)
    }
    expect(platform.jobs["verify-platform-upload"].needs).toContain("standalone-ready")
    expect(platform.jobs["verify-platform-upload"].steps.some((step) => step.run?.includes("release_readback"))).toBe(
      true,
    )
  })

  test("#then the branch rehearsal cannot start the release or request a publishing token", () => {
    for (const key of ["pin-ci", "gate-reuse", "release-metadata"])
      expect(jobs[key].if).toContain(
        "inputs.dry_run != true || github.ref_type != 'branch' || github.ref_name == 'dev'",
      )
    for (const key of ["dry-pack", "dry-verify"]) {
      expect(jobs[key].permissions).toEqual(key === "dry-pack" ? { contents: "read" } : {})
      expect(JSON.stringify(jobs[key])).not.toMatch(/secrets\.|release_npm_publish|npm publish|git push|gh release/)
    }
    expect(jobs["dry-verify"].needs).toEqual(["dry-pack"])
    expect(JSON.stringify(jobs["dry-verify"])).toContain(digest)
  })
})

function helperOnlyUpload(root: string, group: string): string {
  const dir = join(root, group, "upload")
  mkdirSync(dir, { recursive: true })
  copyFileSync(script, join(dir, "release-npm-publish.sh"))
  const sum = `${createHash("sha256")
    .update(readFileSync(join(dir, "release-npm-publish.sh")))
    .digest("hex")}  release-npm-publish.sh\n`
  writeFileSync(join(dir, "SHA256SUMS"), sum)
  return Buffer.from(sum).toString("base64")
}

describe.skipIf(POSIX_WORKFLOW_ONLY)("helper-only release manifests", () => {
  test.each(["platform", "main", "wrapper"])(
    "#given a helper-only %s manifest #then release_verify requires its exact packages",
    (group) => {
      const root = mkdtempSync(join(tmpdir(), "release-verify-empty-"))
      roots.push(root)
      const manifest = helperOnlyUpload(root, group)
      const step = join(root, "verify.sh")
      writeFileSync(
        step,
        `set -euo pipefail\ncd "$GROUP"\ncurl() { echo 404; }\nsource upload/release-npm-publish.sh\nrelease_verify\n`,
      )
      const result = spawnSync("bash", ["-eo", "pipefail", step], {
        cwd: root,
        env: hermeticBashEnv(join(root, "tmp"), {
          GROUP: group,
          MANIFEST: manifest,
          UPLOAD_GROUP: group,
          VERSION: "1.2.3",
          DIST_TAG: "latest",
          OMO_AI_VERSION: "1.2.3-0.beta.1",
          OMO_AI_DIST_TAG: "beta",
          LAZYCODEX_ONLY: "false",
          PUBLISH_LAZYCODEX: "false",
          SKIP_OMO_AI: "true",
        }),
        encoding: "utf8",
      })
      expect(result.status, result.stderr).not.toBe(0)
      expect(`${result.stdout}${result.stderr}`).not.toContain("Verified 0 package(s)")
    },
  )

  test("#given helper-only manifests #when the dry-verify step runs #then verification fails", () => {
    const root = mkdtempSync(join(tmpdir(), "release-dry-verify-"))
    roots.push(root)
    const step = join(root, "dry-verify.sh")
    writeFileSync(
      step,
      jobs["dry-verify"].steps.find((entry) => entry.name === "Check every artifact without registry access")?.run ??
        "",
    )
    const env = {
      VERSION: "1.2.3",
      LAZYCODEX_ONLY: "false",
      PUBLISH_LAZYCODEX: "false",
      SKIP_OMO_AI: "true",
      PLATFORM: helperOnlyUpload(root, "platform"),
      MAIN: helperOnlyUpload(root, "main"),
      WRAPPER: helperOnlyUpload(root, "wrapper"),
    }
    const result = runWorkflowBash(root, step, {
      cwd: root,
      encoding: "utf8",
      env: hermeticBashEnv(join(root, "tmp"), env),
    })
    expect(result.status, `${result.stdout}${result.stderr}`).not.toBe(0)
    expect(`${result.stdout}${result.stderr}`).not.toContain("Verified 0 package(s)")
  })
})

function transfer(group: string, mutation = "", existing = "", beforeManifest = "", readback = "") {
  const root = mkdtempSync(join(tmpdir(), "release-transfer-"))
  roots.push(root)
  const step = join(root, "step.sh")
  const body = upload(group)?.run
  if (!body) throw new Error("no upload step")
  writeFileSync(join(root, "calls"), "")
  writeFileSync(
    step,
    `
set -euo pipefail
if ! command -v sha256sum >/dev/null; then sha256sum() { shasum -a 256 "$@"; }; fi
npm() {
  case "$1" in
    --version) echo 11.18.0 ;;
    view) if [ "$2" = "$EXISTING" ]; then echo "$VERSION"; fi ;;
    publish) echo "$*" >> "$RECORD" ;;
    *) exit 1 ;;
  esac
}
source "${script}"
mkdir "$RUNNER_TEMP/npm-upload"
mkdir package
for file in $FIXTURES; do
  name=\${file%%-[0-9]*}
  version=$VERSION
  if [ "$name" = omo-ai ]; then version=$OMO_AI_VERSION; fi
  printf '{"name":"%s","version":"%s"}' "$name" "$version" > package/package.json
  tar -czf "$RUNNER_TEMP/npm-upload/$file" package/package.json
done
curl() {
  if [ "$EXISTING" != "" ] && [[ "$*" == *"/\${EXISTING/@//}" ]]; then echo 200; else echo 404; fi
}
${beforeManifest}
release_manifest
MANIFEST=$(cut -d= -f2- "$GITHUB_OUTPUT")
mv "$RUNNER_TEMP/npm-upload" upload
${mutation}
${body}
${readback}
`,
  )
  const result = runWorkflowBash(root, step, {
    cwd: root,
    encoding: "utf8",
    env: hermeticBashEnv(join(root, "tmp"), {
      RECORD: join(root, "calls"),
      GITHUB_OUTPUT: join(root, "out"),
      FIXTURES:
        group === "main"
          ? "oh-my-opencode-1.2.3.tgz lazycodex-ai-1.2.3.tgz omo-ai-1.2.3-0.beta.1.tgz"
          : "oh-my-openagent-1.2.3.tgz",
      UPLOAD_GROUP: group,
      READBACK_GROUPS: group,
      VERSION: "1.2.3",
      DIST_TAG: "latest",
      OMO_AI_VERSION: "1.2.3-0.beta.1",
      OMO_AI_DIST_TAG: "beta",
      LAZYCODEX_ONLY: "false",
      PUBLISH_LAZYCODEX: "true",
      SKIP_OMO_AI: "false",
      EXISTING: existing,
    }),
  })
  return {
    status: result.status,
    stdout: result.stdout,
    stderr: result.stderr,
    calls: readFileSync(join(root, "calls"), "utf8").split("\n").filter(Boolean),
  }
}

describe.skipIf(POSIX_WORKFLOW_ONLY)("packed release groups", () => {
  test("#when publishing both groups #then the four packages retain order, tags and provenance", () => {
    const main = transfer("main")
    const wrapper = transfer("wrapper")
    expect(main.status, main.stderr).toBe(0)
    expect(wrapper.status, wrapper.stderr).toBe(0)
    const prefix = "publish --ignore-scripts --access public --provenance --tag "
    expect([...main.calls, ...wrapper.calls]).toEqual([
      prefix + "latest ./oh-my-opencode-1.2.3.tgz",
      prefix + "latest ./lazycodex-ai-1.2.3.tgz",
      prefix + "beta ./omo-ai-1.2.3-0.beta.1.tgz",
      prefix + "latest ./oh-my-openagent-1.2.3.tgz",
    ])
    expect(transfer("main", "", "oh-my-opencode@1.2.3").calls).toEqual(main.calls.slice(1))
  })

  test.each([
    { name: "other", version: "1.2.3-0.beta.1" },
    { name: "omo-ai", version: "9.9.9" },
  ])("#given the final packed manifest has wrong identity %j #then no earlier package uploads", (pkg) => {
    const change = `echo '${JSON.stringify(pkg)}' > package/package.json
tar -czf "$RUNNER_TEMP/npm-upload/omo-ai-1.2.3-0.beta.1.tgz" package/package.json`
    const result = transfer("main", "", "", change)
    expect(result.status).not.toBe(0)
    expect(result.stderr).toContain("Unexpected package identity")
    expect(result.calls).toEqual([])
  })

  const refuse = (message: string) => `
npm() {
  case "$1" in
    --version) echo 11.18.0 ;;
    view) ;;
    publish)
      echo "$*" >> "$RECORD"
      if [[ "$*" == *lazycodex* ]]; then echo 'npm error 409 Conflict - ${message}' >&2; return 1; fi ;;
  esac
}`

  test("#given npm holds a version it does not serve #then the batch stops there and says what to do", () => {
    const held = transfer("main", refuse('Cannot publish over previously staged version "1.2.3".'))
    expect(held.status).not.toBe(0)
    expect(held.calls).toHaveLength(2)
    expect(held.stdout).toContain("npm holds lazycodex-ai@1.2.3")
    expect(held.stdout).toContain("https://registry.npmjs.org/lazycodex-ai/1.2.3")
  })

  test.each([
    'Cannot publish over previously staged version "1.2.4".',
    "You cannot publish over the previously published versions: 1.2.3.",
  ])("#given npm refuses with '%s' #then the upload stops", (message) => {
    const refused = transfer("main", refuse(message))
    expect(refused.status).not.toBe(0)
    expect(refused.calls).toHaveLength(2)
    expect(refused.stdout).not.toContain("npm holds")
  })

  test("#then an inconclusive registry lookup prevents the upload", () => {
    const result = transfer("main", "curl() { echo 503; }")
    expect(result.status).not.toBe(0)
    expect(result.calls).toEqual([])
  })

  test.each([false, true])(
    "#given several registry misses #then readback resumes without publishing again, expired=%s",
    (expired) => {
      const verify = `
export MAIN_INTEGRITY=$(sed -n 's/^integrity=//p' "$GITHUB_OUTPUT")
export WRAPPER_INTEGRITY='[]' PLATFORM_INTEGRITY='[]'
cat > delayed.cjs <<'JS'
const records = JSON.parse(process.env.MAIN_INTEGRITY)
let now = 0
Date.now = () => now
global.setTimeout = (resolve, ms) => {
  now += ms
  if (now > 180000) throw Error("unbounded wait")
  resolve()
}
const urls = new Set()
let probes = 0
global.fetch = async (url, options) => {
  const [,name,version] = new URL(url).pathname.split("/")
  if (urls.has(url) || options.cache !== "no-store" || !options.headers?.["Cache-Control"]?.includes("no-cache"))
    throw Error("cached probe")
  urls.add(url)
  if (name === "omo-ai") {
    probes++
    if (probes === 1) throw Error("connection reset")
    if (probes === 2) return { ok: false, status: 503 }
    if (process.env.EXPIRE === "true" || probes <= 5) return { ok: false, status: 404 }
  }
  return { ok: true, status: 200, json: () => ({ name, version, dist: records.find(entry => entry.name === name) }) }
}
process.on("exit", () => {
  if (urls.size !== probes + 2 || (process.env.EXPIRE === "true" ? now !== 180000 : probes !== 6))
    process.exitCode = 2
})
JS
export NODE_OPTIONS="--require=./delayed.cjs"
${expired ? 'rc=0; EXPIRE=true release_readback 2> failure || rc=$?; test "$rc" = 1; grep -q "omo-ai.*HTTP 404" failure' : ""}
release_readback`
      const result = transfer("main", "", "", "", verify)
      expect(result.status, result.stderr).toBe(0)
      expect(result.calls).toHaveLength(3)
    },
  )

  test.each([false, true])("#then readback checks every tarball once, mismatch=%s", (mismatch) => {
    const verify = `
export MAIN_INTEGRITY=$(sed -n 's/^integrity=//p' "$GITHUB_OUTPUT")
export WRAPPER_INTEGRITY='[]' PLATFORM_INTEGRITY='[]'
cat > mock.cjs <<'JS'
const fs = require('node:fs')
const calls = new Set()
global.fetch = async (url, options) => {
  if (calls.has(url) || options.cache !== "no-store") throw Error("unexpected request")
  calls.add(url)
  const [,name,version] = new URL(url).pathname.split("/")
  const bytes = fs.readFileSync(name + "-" + version + ".tgz")
  if (${mismatch} && name === "omo-ai") bytes[0] ^= 1
  const integrity = "sha512-" + require("node:crypto").createHash("sha512").update(bytes).digest("base64")
  return { ok: true, json: () => ({ name, version, dist: { integrity } }) }
}
process.on("exit", () => { if (calls.size !== 3) process.exitCode = 1 })
JS
NODE_OPTIONS="--require=./mock.cjs" release_readback`
    const result = transfer("main", "", "", "", verify)
    if (mismatch) {
      expect(result.status).not.toBe(0)
      expect(result.stderr).toContain("registry integrity mismatch")
    } else expect(result.status, result.stderr).toBe(0)
  })

  test.each([
    "echo bad >> upload/omo-ai-1.2.3-0.beta.1.tgz",
    "rm upload/lazycodex-ai-1.2.3.tgz",
    "touch upload/extra",
    "echo bad >> upload/release-npm-publish.sh",
    "SKIP_OMO_AI=true",
    "VERSION=1.2.4",
  ])("#when the handoff changes (%s) #then nothing is uploaded", (mutation) => {
    const result = transfer("main", mutation)
    expect(result.status).not.toBe(0)
    expect(result.calls).toEqual([])
  })
})

describe("hosted release decisions", () => {
  test("#then pack-main resolves omo-ai locally before deciding whether to pack", () => {
    const pack = jobs["pack-main"]
    expect(JSON.stringify(pack)).not.toContain("release-metadata.outputs.already_published")
    const lookup = pack.steps.find((s) => s.id === "check-omo-ai")
    expect(lookup?.env?.OMO_AI_VERSION).toBe(`\${{ needs.release-metadata.outputs.omo_ai_version }}`)
    for (const name of ["Build omo-ai payload", "Pack omo-ai", "Verify omo-ai payload"])
      expect(pack.steps.find((s) => s.name === name)?.if).toContain("steps.check-omo-ai.outputs.skip")
  })

  test("#then both hosted readbacks are independent of the polling job and stable fails closed", () => {
    for (const name of ["land-release-state", "beta-alert"]) {
      expect(jobs[name].needs).not.toContain("registry-wait")
      expect(jobs[name].steps.find((s) => s.id === "readback")?.if).not.toContain("registry-wait")
    }
    const required = jobs["land-release-state"].steps.find(
      (s) => s.run?.includes("exit 1") && s.if?.includes("steps.readback.outcome"),
    )
    expect(required?.if).toContain("inputs.channel != 'beta'")
  })
})

describe.skipIf(POSIX_WORKFLOW_ONLY)("registry decisions on hosted jobs", () => {
  test.each(["200", "404", "403", "503", "000"])(
    "#given HTTP %s #then only definite omo-ai results enable packing or skipping",
    (code) => {
      const step = jobs["pack-main"].steps.find((s) => s.id === "check-omo-ai")
      if (!step?.run) throw Error("missing registry check in pack-main")
      const root = mkdtempSync(join(tmpdir(), "omo-check-"))
      roots.push(root)
      const path = join(root, "step.sh")
      writeFileSync(path, `curl() { [[ "$*" == *"/omo-ai/1.2.3"* ]] || exit 1; echo ${code}; }\n${step.run}`)
      const output = join(root, "out")
      const result = runWorkflowBash(root, path, {
        cwd: root,
        encoding: "utf8",
        env: hermeticBashEnv(join(root, "tmp"), { OMO_AI_VERSION: "1.2.3", GITHUB_OUTPUT: output }),
      })
      if (code === "200" || code === "404") {
        expect(result.status).toBe(0)
        expect(readFileSync(output, "utf8").trim()).toBe("skip=" + String(code === "200"))
      } else expect(result.status).not.toBe(0)
    },
  )

  test.each(["registry", "tag", "provenance", "ignore-scripts"])(
    "#given publishConfig.%s #then no package uploads",
    (key) => {
      const change = `echo '{"name":"omo-ai","version":"1.2.3-0.beta.1","publishConfig":{"${key}":"other"}}' > package/package.json
tar -czf "$RUNNER_TEMP/npm-upload/omo-ai-1.2.3-0.beta.1.tgz" package/package.json`
      const result = transfer("main", "", "", change)
      expect(result.status).not.toBe(0)
      expect(result.stderr).toContain("publishConfig")
      expect(result.calls).toEqual([])
    },
  )
  test.each(["404", "500"])("#given a missing expected tarball and HTTP %s #then the upload fails", (code) => {
    const result = transfer("wrapper", `curl() { echo ${code}; }`, "", 'rm "$RUNNER_TEMP/npm-upload/"*.tgz')
    expect(result.status).not.toBe(0)
    expect(result.calls).toEqual([])
  })
  test("#then an earlier upload still has an integrity record for hosted readback", () => {
    const change = `rm "$RUNNER_TEMP/npm-upload/"*.tgz
curl() {
  while [ "$1" != -o ]; do shift; done
  echo '{"name":"oh-my-openagent","version":"1.2.3","dist":{"integrity":"sha512-${Buffer.alloc(64).toString("base64")}"}}' > "$2"
  echo 200
}`
    const result = transfer("wrapper", "", "", change, 'grep -q \'"name":"oh-my-openagent"\' "$GITHUB_OUTPUT"')
    expect(result.status, result.stderr).toBe(0)
    expect(result.calls).toEqual([])
  })
})
