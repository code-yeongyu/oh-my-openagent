/// <reference types="bun-types" />

// Release contract: oh-my-openagent pins oh-my-opencode exactly, so a wrapper version npm serves before its payload
// fails every install with ETARGET. The wrapper may only be published after oh-my-opencode published and after
// npm serves it, from the checked-in wrapper directory, and the registry wait must cover the wrapper too.

import { describe, expect, test } from "bun:test"
import { spawnSync } from "node:child_process"
import { readFileSync } from "node:fs"
import { load } from "js-yaml"

import { evaluate } from "../test-support/github-expression"
import { type Workflow, upstreamOf } from "./fixtures/publish-workflow-graph"
import { POSIX_WORKFLOW_ONLY } from "./fixtures/workflow-shell"

const workflow = load(readFileSync(new URL("../.github/workflows/publish.yml", import.meta.url), "utf8")) as Workflow

type Step = NonNullable<Workflow["jobs"][string]["steps"]>[number] & {
  "working-directory"?: string
  with?: Record<string, string>
}

const steps = (job: string): Step[] => [...(workflow.jobs[job]?.steps ?? [])]
const runs = (step: Step, command: string) => (step.run ?? "").includes(command)
const isWrapperPublish = (step: Step) =>
  (step.env?.UPLOAD_GROUP === "wrapper" && runs(step, "release_npm_publish --packed oh-my-openagent")) ||
  ((runs(step, "npm publish") || runs(step, "release_npm_publish")) &&
    step["working-directory"] === "packages/oh-my-openagent-wrapper")

describe("oh-my-openagent wrapper publish order", () => {
  test("#given publish.yml #when every npm publish is read #then only publish-wrapper publishes the wrapper", () => {
    const publishers = Object.keys(workflow.jobs).filter((job) => steps(job).some(isWrapperPublish))
    expect(publishers).toEqual(["publish-wrapper"])
    const renames = Object.keys(workflow.jobs).filter((job) =>
      steps(job).some((step) => runs(step, '.name = "oh-my-openagent"')),
    )
    expect(renames).toEqual([])
  })

  test("#given publish-wrapper #when its graph is read #then it waits for the job that publishes oh-my-opencode", () => {
    const payloadPublisher = Object.keys(workflow.jobs).find((job) =>
      steps(job).some(
        (step) => step.env?.UPLOAD_GROUP === "main" && runs(step, "release_npm_publish --packed oh-my-opencode"),
      ),
    )
    expect(payloadPublisher).toBe("publish-main")
    expect(upstreamOf(workflow, "publish-wrapper").has("publish-main")).toBe(true)
    expect(upstreamOf(workflow, "wrapper-ready").has("publish-main")).toBe(true)
    expect(workflow.jobs["wrapper-ready"]?.if).toContain("needs.publish-main.result == 'success'")
    expect(upstreamOf(workflow, "publish-wrapper").has("wrapper-ready")).toBe(true)
    expect(workflow.jobs["publish-wrapper"]?.if).toContain("needs.wrapper-ready.result == 'success'")
  })

  test("#given a prepared release #then only the packer needing the signed helper waits for platform builds", () => {
    const github = { repository: "code-yeongyu/oh-my-openagent", event_name: "workflow_dispatch" }
    const inputs = { prepared_release_sha: "a".repeat(40), dry_run: false, lazycodex_only: false, skip_platform: false }
    const needs = Object.fromEntries(Object.keys(workflow.jobs).map((name) => [name, { result: "success" }]))
    const packers = ["pack-main", "pack-main-early"]
    expect(steps("pack-main-early")).toEqual(steps("pack-main"))
    expect(upstreamOf(workflow, "pack-main").has("publish-platform")).toBe(true)
    for (const job of ["pack-main-early", "release-build"]) {
      expect(upstreamOf(workflow, job).has("publish-platform")).toBe(false)
      expect(upstreamOf(workflow, job).has("tag-prepared-source")).toBe(true)
    }
    for (const skip_omo_ai of [false, true]) {
      const context = { github, inputs: { ...inputs, skip_omo_ai }, needs }
      const selected = (overrides: Record<string, { result: string }>) =>
        packers.filter((name) => evaluate(workflow.jobs[name]?.if, { ...context, needs: { ...needs, ...overrides } }))
      expect(selected({ "shipped-runner-guard": { result: "failure" } })).toEqual([])
      expect(selected({})).toEqual([skip_omo_ai ? "pack-main-early" : "pack-main"])
      expect(selected({ "publish-platform": { result: "failure" } })).toEqual(skip_omo_ai ? ["pack-main-early"] : [])
      expect(selected({ "tag-prepared-source": { result: "failure" } })).toEqual([])
      for (const name of packers)
        expect(evaluate(workflow.jobs[name]?.if, { ...context, inputs: { ...context.inputs, dry_run: true } })).toBe(
          false,
        )
      expect(
        evaluate(workflow.jobs["publish-platform"]?.if, {
          ...context,
          needs: { ...needs, "verify-release-notes": { result: "failure" } },
        }),
      ).toBe(false)
      expect(
        evaluate(workflow.jobs["platform-ready"]?.if, {
          ...context,
          needs: { ...needs, "publish-platform": { result: "failure" } },
        }),
      ).toBe(false)
    }
  })

  test("#then both uploads require one successful packer, one skipped packer and a successful readiness check", () => {
    const github = { repository: "code-yeongyu/oh-my-openagent", event_name: "workflow_dispatch" }
    const inputs = { prepared_release_sha: "a".repeat(40), dry_run: false }
    const results = ["skipped", "success", "failure", "cancelled"]
    for (const [job, ready] of [
      ["publish-main", "platform-ready"],
      ["publish-wrapper", "wrapper-ready"],
    ]) {
      for (const normal of results)
        for (const early of results)
          for (const result of results) {
            const needs = {
              "release-metadata": { result: "success" },
              "shipped-runner-guard": { result: "success" },
              "pack-main": { result: normal },
              "pack-main-early": { result: early },
              [ready]: { result },
            }
            expect(evaluate(workflow.jobs[job]?.if, { github, inputs, needs })).toBe(
              result === "success" && [normal, early].sort().join(",") === "skipped,success",
            )
          }
    }
  })

  test("#given a prepared release #when the mode changes #then only a live payload release can publish its wrapper", () => {
    const allowed = (lazycodex_only: boolean, dry_run: boolean, mainResult: string) => {
      const github = { repository: "code-yeongyu/oh-my-openagent", event_name: "workflow_dispatch" }
      const inputs = { lazycodex_only, dry_run, prepared_release_sha: "a".repeat(40) }
      const needs = {
        "shipped-runner-guard": { result: "success" },
        "release-pool": { result: "success" },
        "release-metadata": { result: "success" },
        "publish-main": { result: mainResult },
        "pack-main": { result: "success" },
        "pack-main-early": { result: "skipped" },
      }
      const pack = evaluate(workflow.jobs["wrapper-ready"]?.if, { github, inputs, needs })
      return evaluate(workflow.jobs["publish-wrapper"]?.if, {
        github,
        inputs,
        needs: { ...needs, "wrapper-ready": { result: pack ? "success" : "skipped" } },
      })
    }

    expect(allowed(false, false, "success")).toBe(true)
    expect(allowed(false, false, "failure")).toBe(false)
    expect(allowed(true, false, "success")).toBe(false)
    expect(allowed(false, true, "success")).toBe(false)
  })

  test("#given publish-wrapper #when its steps are read #then the payload wait and the shape check precede the publish", () => {
    const job = steps("pack-main")
    const ready = steps("wrapper-ready")
    const wait = ready.findIndex((step) =>
      runs(step, 'node script/wait-registry-versions.mjs "oh-my-opencode@$VERSION"'),
    )
    const shape = job.findIndex((step) => runs(step, "node script/verify-openagent-wrapper.mjs"))
    const pack = job.findIndex((step) => runs(step, 'release_pack oh-my-openagent "$VERSION"'))
    const checksum = job.findIndex((step) => step.name === "Checksum packed wrapper" && runs(step, "release_manifest"))
    const upload = job.findIndex(
      (step) => step.uses?.startsWith("actions/upload-artifact@") && step.with?.name === "npm-wrapper",
    )
    expect(wait).toBeGreaterThan(-1)
    expect(shape).toBeGreaterThan(-1)
    expect(upstreamOf(workflow, "wrapper-ready").has("pack-main")).toBe(true)
    expect(pack).toBeGreaterThan(shape)
    expect(job[pack]?.["working-directory"]).toBe("packages/oh-my-openagent-wrapper")
    expect(ready[wait]?.if).toBe(
      "(needs.pack-main.outputs.wrapper_skip || needs.pack-main-early.outputs.wrapper_skip) != 'true'",
    )
    expect(job[shape]?.if).toBe("steps.wrapper_check.outputs.skip == 'false'")
    expect(job[pack]?.if).toBe(job[shape]?.if)
    expect(checksum).toBeGreaterThan(pack)
    expect(upload).toBeGreaterThan(checksum)
    expect(job[upload]?.with?.name).toBe("npm-wrapper")

    const hosted = steps("publish-wrapper")
    const download = hosted.findIndex((step) => step.uses?.startsWith("actions/download-artifact@"))
    const publish = hosted.findIndex(isWrapperPublish)
    expect(download).toBeGreaterThan(-1)
    expect(hosted[download]?.with?.name).toBe(job[upload]?.with?.name)
    expect(publish).toBeGreaterThan(download)
    expect(hosted[publish]?.env?.MANIFEST).toBe(
      `\${{ needs.pack-main.outputs.wrapper_manifest || needs.pack-main-early.outputs.wrapper_manifest }}`,
    )
  })

  test("#given publish-wrapper #when the payload is staged #then it is read as the verified tarball after the wait, never through npm pack", () => {
    const job = steps("wrapper-ready")
    const wait = job.findIndex((step) => runs(step, 'node script/wait-registry-versions.mjs "oh-my-opencode@$VERSION"'))
    const fetch = job.findIndex((step) =>
      runs(step, 'node script/fetch-registry-tarball.mjs "oh-my-opencode@$VERSION"'),
    )
    const compare = job.findIndex((step) => runs(step, 'cmp - "$RUNNER_TEMP/published.schema.json"'))
    expect(wait).toBeGreaterThan(-1)
    expect(fetch).toBeGreaterThan(wait)
    expect(compare).toBeGreaterThanOrEqual(fetch)
    expect(job[compare]?.if).toBe(job[wait]?.if)
    expect(job[compare]?.run).toContain("package/dist/oh-my-opencode.schema.json")
    expect(job[compare]?.run).toContain("package/oh-my-opencode.schema.json")
    expect(job[compare]?.run).toContain("set -euo pipefail")
    expect(job.filter((step) => runs(step, "npm pack"))).toEqual([])
  })

  test("#given registry-wait #when its graph is read #then it reads the wrapper back after publish-wrapper", () => {
    expect(upstreamOf(workflow, "registry-wait").has("publish-wrapper")).toBe(true)
  })
})

// v5.1.214: npm still missed one of the twelve packages when a limit of 30 minutes ended both the wait and its job.
describe.skipIf(POSIX_WORKFLOW_ONLY)("the wait for the platform packages", () => {
  const job = workflow.jobs["platform-ready"] as { "timeout-minutes"?: number }
  const wait = steps("platform-ready").find((step) => runs(step, "PROPAGATION_SECONDS"))?.run ?? ""

  /** Runs the step on a clock of its own: each question takes `answer` s, each pause its length. */
  function run(answer: number, late: number) {
    const clock = `
sleep() { SECONDS=$((SECONDS + $1)); }
curl() { case "$*" in *linux-x64-baseline/*) if [ "$SECONDS" -ge ${late} ]; then echo 200; else echo 404; fi ;; *) echo 200 ;; esac; }
`
    const question = 'STATUS="$(curl'
    expect(wait.split(question)).toHaveLength(2)
    const body = wait.split(question).join(`SECONDS=$((SECONDS + ${answer})); ${question}`)
    const result = spawnSync("bash", ["-c", clock + body], {
      encoding: "utf8",
      env: { ...process.env, VERSION: "1.2.3" },
    })
    return { status: result.status, out: result.stdout + result.stderr }
  }

  test("#given a package that is an hour late #then it names it once and goes on when npm serves it", () => {
    const { status, out } = run(0, 3600)
    expect(status, out).toBe(0)
    expect(out.match(/::warning::npm does not serve yet: oh-my-opencode-linux-x64-baseline /g)).toHaveLength(1)
  })

  test("#given a package npm never serves and answers that take 15 s #then it stops in time and names it", () => {
    const { status, out } = run(15, 1e9)
    expect(status).toBe(1)
    const seconds = Number(/Still absent after (\d+) s/.exec(out)?.[1])
    expect(seconds).toBeGreaterThanOrEqual(90 * 60)
    expect(seconds).toBeLessThan((job["timeout-minutes"] ?? 0) * 60 - 5 * 60)
    expect(out).toContain("::error::  oh-my-opencode-linux-x64-baseline@1.2.3")
  })
})
