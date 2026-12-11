/// <reference types="bun-types" />

import { afterEach, describe, expect, test } from "bun:test"
import { spawnSync } from "node:child_process"
import { mkdtempSync, readFileSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { z } from "zod"
import { removeTreeSync } from "../test-support/remove-tree"
import { hermeticGitEnv, POSIX_WORKFLOW_ONLY, runWorkflowBash, writeHermeticGitConfig } from "./fixtures/workflow-shell"

/**
 * #14818 / #16474: a release is cut from one pinned commit with green CI. The parent run stamps the pin, pushes the
 * stamp to release/v<version> and tags it there; nothing on the publish path reads, merges into or waits on dev. The
 * stamp returns to dev afterwards through land-release-state, an ordinary PR nothing waits on. These cases run the
 * workflow's own step bodies against real git histories in which dev moves under the release.
 */

const workflowText = readFileSync(new URL("../.github/workflows/publish.yml", import.meta.url), "utf8").replace(
  /\r\n/g,
  "\n",
)
const Step = z.object({
  id: z.string().optional(),
  name: z.string().optional(),
  if: z.string().optional(),
  run: z.string().optional(),
})
const Job = z.object({
  needs: z.union([z.string(), z.array(z.string())]).optional(),
  if: z.string().optional(),
  permissions: z.record(z.string(), z.string()).optional(),
  steps: z.array(Step).default([]),
})
const workflow = z.object({ jobs: z.record(z.string(), Job) }).parse(Bun.YAML.parse(workflowText))
const admissionPath = new URL("../.github/scripts/release-source-admission.sh", import.meta.url).pathname

function job(name: string): z.infer<typeof Job> {
  const found = workflow.jobs[name]
  if (!found) throw new Error(`publish.yml has no job ${name}`)
  return found
}

function stepRun(jobName: string, id: string): string {
  const run = job(jobName).steps.find((step) => step.id === id)?.run
  if (!run) throw new Error(`publish.yml ${jobName} has no step id=${id} with a run block`)
  return run
}

function needsOf(name: string): readonly string[] {
  const needs = job(name).needs
  return needs === undefined ? [] : typeof needs === "string" ? [needs] : needs
}

const TOKEN_URL = "https://x-access-token:test-token@github.com/owner/repo.git"

interface Fixture {
  readonly root: string
  readonly origin: string
  readonly seed: string
  readonly work: string
  readonly gitConfig: string
}

const fixtures: Fixture[] = []
afterEach(() => {
  for (const fixture of fixtures.splice(0)) removeTreeSync(fixture.root, { maxRetries: 10, retryDelay: 200 })
})

function env(fixture: Fixture, cwd: string, extra: Record<string, string> = {}): Record<string, string> {
  return hermeticGitEnv({ home: cwd, gitConfig: fixture.gitConfig, tempDir: join(fixture.root, "tmp"), extra })
}

function git(fixture: Fixture, cwd: string, args: readonly string[]): string {
  const result = spawnSync("git", ["-c", "user.email=t@t", "-c", "user.name=t", ...args], {
    cwd,
    encoding: "utf8",
    env: env(fixture, cwd),
  })
  if (result.status !== 0) throw new Error(`git ${args.join(" ")} failed: ${result.stderr}`)
  return result.stdout.trim()
}

function commit(fixture: Fixture, cwd: string, file: string, content: string, message: string): string {
  writeFileSync(join(cwd, file), content)
  git(fixture, cwd, ["add", file])
  git(fixture, cwd, ["commit", "-q", "-m", message])
  return git(fixture, cwd, ["rev-parse", "HEAD"])
}

function createFixture(): Fixture & { readonly pin: string } {
  const root = mkdtempSync(join(tmpdir(), "publish-from-pin-"))
  const origin = join(root, "origin.git")
  const seed = join(root, "seed")
  const work = join(root, "work")
  const gitConfig = join(root, "gitconfig")
  // The credential step rewrites origin to the token URL; the fixture maps that URL back to the bare origin.
  writeHermeticGitConfig(gitConfig, `[url "${origin}"]\n\tinsteadOf = ${TOKEN_URL}\n`)
  const fixture: Fixture = { root, origin, seed, work, gitConfig }
  fixtures.push(fixture)
  git(fixture, root, ["init", "-q", "--bare", origin])
  git(fixture, root, ["init", "-q", "-b", "dev", seed])
  const pin = commit(fixture, seed, "bundle.js", "pin bundle\n", "pin")
  git(fixture, seed, ["remote", "add", "origin", origin])
  git(fixture, seed, ["push", "-q", "origin", "dev", "dev:master"])
  git(fixture, root, ["clone", "-q", origin, work])
  return { ...fixture, pin }
}

function stamp(fixture: Fixture, pin: string, version: string): string {
  git(fixture, fixture.work, ["checkout", "-q", "-B", `release/v${version}-source-state`, pin])
  return commit(fixture, fixture.work, "bundle.js", `stamped ${version}\n`, `release: v${version}`)
}

/** A later dev merge that regenerates the same file the stamp regenerates (the 5.1.106 and #14818 failures). */
function moveDev(fixture: Fixture): string {
  git(fixture, fixture.seed, ["checkout", "-q", "dev"])
  const moved = commit(fixture, fixture.seed, "bundle.js", "dev regenerated the bundle\n", "later dev merge")
  git(fixture, fixture.seed, ["push", "-q", "origin", "dev"])
  return moved
}

function run(
  fixture: Fixture,
  body: string,
  extra: Record<string, string>,
): { status: number; text: string; outputs: Record<string, string> } {
  const outputFile = join(fixture.root, `output-${Math.random().toString(36).slice(2)}`)
  writeFileSync(outputFile, "")
  const script = join(fixture.root, `step-${Math.random().toString(36).slice(2)}.sh`)
  writeFileSync(script, body)
  const result = runWorkflowBash(fixture.root, script, {
    cwd: fixture.work,
    encoding: "utf8",
    timeout: 20_000,
    env: env(fixture, fixture.work, { GITHUB_OUTPUT: outputFile, GITHUB_REPOSITORY: "owner/repo", ...extra }),
  })
  const outputs: Record<string, string> = {}
  for (const line of readFileSync(outputFile, "utf8").split("\n")) {
    const i = line.indexOf("=")
    if (i > 0) outputs[line.slice(0, i)] = line.slice(i + 1)
  }
  return { status: result.status ?? -1, text: `${result.stdout}${result.stderr}`, outputs }
}

function runPrepareSelection(fixture: Fixture, version: string, pin: string) {
  const body = stepRun("prepare-release-state", "prepare")
  const cut = body.indexOf("CURRENT_VERSION=")
  if (cut < 0) throw new Error("prepare no longer stamps manifests")
  return run(fixture, body.slice(0, cut), {
    VERSION: version,
    OMO_AI_VERSION: version,
    SOURCE_SHA: pin,
    PREPARED_RELEASE_SHA: "",
    LAZYCODEX_ONLY: "",
    GITHUB_SHA: pin,
  })
}

function runAdmission(fixture: Fixture, extra: Record<string, string>) {
  return run(
    fixture,
    `source "${admissionPath}"\nadmit_release_source\necho "admitted=$SOURCE_SHA" >> "$GITHUB_OUTPUT"\n`,
    {
      LAZYCODEX_ONLY: "",
      PREPARED_RELEASE_SHA: "",
      GITHUB_SHA: "",
      ...extra,
    },
  )
}

describe("publish.yml cuts a release from one pinned commit (#14818)", () => {
  test("#then prepare-release-state opens no pull request and cannot write one", () => {
    const prepare = job("prepare-release-state")
    for (const step of prepare.steps) expect(step.run ?? "").not.toMatch(/\bgh pr\b/)
    expect(prepare.permissions?.["pull-requests"]).toBeUndefined()
  })

  test("#then every omo release is pinned: pin-ci runs without a source_sha and admission refuses an empty one", () => {
    expect(job("pin-ci").if ?? "").not.toContain("inputs.source_sha")
  })

  test("#then a dry run reaches no step or job that pushes, tags, dispatches or opens a PR", () => {
    const releaseBranch = job("prepare-release-state").steps.find((step) => step.id === "release_branch")
    expect(releaseBranch).toMatchObject({ if: expect.stringContaining("inputs.dry_run != true") })
    for (const name of ["verify-exact-pinned-stamp", "dispatch-provenance-safe-publish"])
      expect(job(name).if ?? "").toContain("inputs.dry_run != true")
    for (const name of ["tag-prepared-source", "land-release-state"])
      expect(job(name).if ?? "").toContain("inputs.prepared_release_sha != ''")
  })

  test("#then the stamp returns to dev only after the release, and no job waits on that landing", () => {
    expect(needsOf("land-release-state")).toContain("release")
    for (const name of Object.keys(workflow.jobs)) expect(needsOf(name)).not.toContain("land-release-state")
    expect(workflow.jobs["emergency-land"]).toBeUndefined()
  })
})

describe.skipIf(POSIX_WORKFLOW_ONLY)("publish.yml release source on a moving dev (#14818)", () => {
  test("#given dev moved past the pin before dispatch #when preparing #then the stamp branch starts at the pin", () => {
    const fixture = createFixture()
    moveDev(fixture)

    const prepared = runPrepareSelection(fixture, "9.9.9", fixture.pin)

    expect(prepared.status, prepared.text).toBe(0)
    expect(git(fixture, fixture.work, ["branch", "--show-current"])).toBe("release/v9.9.9-source-state")
    expect(git(fixture, fixture.work, ["rev-parse", "HEAD"])).toBe(fixture.pin)
  })

  test("#given dev regenerates the stamped file after the stamp #when the stamp is published #then release/v<version> and the release SHA are the stamp", () => {
    const fixture = createFixture()
    const prepared = runPrepareSelection(fixture, "9.9.9", fixture.pin)
    expect(prepared.status, prepared.text).toBe(0)
    const stamped = stamp(fixture, fixture.pin, "9.9.9")
    const devHead = moveDev(fixture)

    const pushed = run(fixture, stepRun("prepare-release-state", "release_branch"), {
      GH_TOKEN: "test-token",
      BRANCH: "release/v9.9.9",
    })

    expect(pushed.status, pushed.text).toBe(0)
    expect(pushed.outputs.release_sha).toBe(stamped)
    expect(git(fixture, fixture.seed, ["ls-remote", "origin", "refs/heads/release/v9.9.9"]).split("\t")[0]).toBe(
      stamped,
    )
    expect(git(fixture, fixture.seed, ["ls-remote", "origin", "refs/heads/dev"]).split("\t")[0]).toBe(devHead)
  })

  test("#given release/v<version> already holds another commit #when a stamp is published #then it refuses", () => {
    const fixture = createFixture()
    git(fixture, fixture.seed, ["push", "-q", "origin", `${fixture.pin}:refs/heads/release/v9.9.9`])
    stamp(fixture, fixture.pin, "9.9.9")

    const pushed = run(fixture, stepRun("prepare-release-state", "release_branch"), {
      GH_TOKEN: "test-token",
      BRANCH: "release/v9.9.9",
    })

    expect(pushed.status).not.toBe(0)
    expect(pushed.outputs.release_sha).toBeUndefined()
  })

  for (const holder of ["tag", "branch"] as const) {
    test(`#given a published stamp off dev held by its ${holder} #when the release resumes after dev moved #then the stamp is reused`, () => {
      const fixture = createFixture()
      const stamped = stamp(fixture, fixture.pin, "9.9.9")
      const ref = holder === "tag" ? "refs/tags/v9.9.9" : "refs/heads/release/v9.9.9"
      git(fixture, fixture.work, ["push", "-q", "origin", `${stamped}:${ref}`])
      git(fixture, fixture.work, ["checkout", "-q", "--detach", fixture.pin])
      moveDev(fixture)

      const resumed = runPrepareSelection(fixture, "9.9.9", fixture.pin)

      expect(resumed.status, resumed.text).toBe(0)
      expect(resumed.outputs.release_sha).toBe(stamped)
      expect(resumed.outputs.needs_push).toBe("false")
    })
  }

  test("#given a release tag whose first parent is not the pin #when the release resumes #then it refuses", () => {
    const fixture = createFixture()
    moveDev(fixture)
    const grandchild = commit(fixture, fixture.seed, "bundle.js", "two merges later\n", "second dev merge")
    git(fixture, fixture.seed, ["push", "-q", "origin", "dev", `${grandchild}:refs/tags/v9.9.9`])

    const resumed = runPrepareSelection(fixture, "9.9.9", fixture.pin)

    expect(resumed.status).not.toBe(0)
    expect(resumed.outputs.release_sha).toBeUndefined()
  })

  test("#given the tagged child of a stamp that never reached dev #when the pin is admitted #then the stamp is accepted", () => {
    const fixture = createFixture()
    const stamped = stamp(fixture, fixture.pin, "9.9.9")
    moveDev(fixture)
    git(fixture, fixture.work, ["fetch", "-q", "origin"])

    const admitted = runAdmission(fixture, {
      SOURCE_SHA: fixture.pin,
      PREPARED_RELEASE_SHA: stamped,
      GITHUB_SHA: stamped,
    })

    expect(admitted.status, admitted.text).toBe(0)
    expect(admitted.outputs.admitted).toBe(fixture.pin)
  })

  test("#given a prepared commit whose first parent is not the pin #when admitted #then it refuses", () => {
    const fixture = createFixture()
    const devHead = moveDev(fixture)
    git(fixture, fixture.work, ["fetch", "-q", "origin"])
    git(fixture, fixture.work, ["checkout", "-q", "--detach", devHead])
    const forged = commit(fixture, fixture.work, "bundle.js", "forged\n", "release: v9.9.9")

    const admitted = runAdmission(fixture, {
      SOURCE_SHA: fixture.pin,
      PREPARED_RELEASE_SHA: forged,
      GITHUB_SHA: forged,
    })

    expect(admitted.status).not.toBe(0)
  })

  test("#given no source_sha #when an omo release is admitted #then it refuses", () => {
    const fixture = createFixture()

    const admitted = runAdmission(fixture, { SOURCE_SHA: "" })

    expect(admitted.status).not.toBe(0)
    expect(admitted.text).toContain("source_sha")
  })
})
