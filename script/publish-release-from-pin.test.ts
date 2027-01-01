/// <reference types="bun-types" />

import { afterEach, describe, expect, test } from "bun:test"
import { spawnSync } from "node:child_process"
import { mkdirSync, mkdtempSync, readFileSync, symlinkSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { z } from "zod"
import { removeTreeSync } from "../test-support/remove-tree"
import { hermeticGitEnv, POSIX_WORKFLOW_ONLY, runWorkflowBash, writeHermeticGitConfig } from "./fixtures/workflow-shell"

/**
 * #14818 / #16474: a release is cut from one pinned commit with green CI. The parent run stamps the pin, pushes the
 * stamp to release/v<version> and tags it there; nothing on the publish path reads, merges into or waits on dev. The
 * stamp returns through an ordinary PR after land-release-state wakes the reconciler. These cases run the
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
const scriptsDir = new URL("../.github/scripts", import.meta.url).pathname
const preChangeAdmissionPath = new URL("./fixtures/release-source-admission.before-14818.sh", import.meta.url).pathname
const prePinnedLazycodexAdmissionPath = new URL("./fixtures/release-source-admission.before-16640.sh", import.meta.url)
  .pathname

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
  // The prepare step sources its git retry helper from the dispatch commit (GITHUB_SHA), which these cases set to the pin.
  mkdirSync(join(seed, ".github/scripts"), { recursive: true })
  writeFileSync(
    join(seed, ".github/scripts/release-git-retry.sh"),
    readFileSync(join(scriptsDir, "release-git-retry.sh")),
  )
  git(fixture, seed, ["add", ".github"])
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
  const body = stepRun("generate-release-state", "prepare")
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

  // #16566 review (P2): pin-ci runs on a dry run too. With no reusable green release-ci run it used to create a
  // release-ci ref and dispatch ci.yml; a dry run now writes neither and gate-reuse judges the pin's own push run.
  function runPinCi(fixture: Fixture & { readonly pin: string }, dryRun: boolean) {
    const bin = join(fixture.root, "bin")
    const calls = join(fixture.root, "gh-calls")
    mkdirSync(bin, { recursive: true })
    writeFileSync(calls, "")
    writeFileSync(
      join(bin, "gh"),
      `#!/usr/bin/env bash
printf '%s\\n' "$*" >> "${calls}"
case "$*" in
  *contents/.github/workflows/ci.yml*) echo '{"on":{"push":{},"workflow_dispatch":{}}}' ;;
  *"workflows/ci.yml --jq .id"*) echo 1 ;;
  *"workflows/publish.yml --jq .id"*) echo 2 ;;
  *dispatches*) echo 99 ;;
esac
`,
      { mode: 0o755 },
    )
    writeFileSync(join(bin, "yq"), "#!/usr/bin/env bash\ncat\n", { mode: 0o755 })
    const body = stepRun("pin-ci", "pin").replaceAll("source .github/scripts/", `source ${scriptsDir}/`)
    const result = run(fixture, body, {
      PATH: `${bin}:${process.env.PATH ?? ""}`,
      GH_REPO: "owner/repo",
      SOURCE_SHA: fixture.pin,
      LAZYCODEX_ONLY: "false",
      PREPARED_RELEASE_SHA: "",
      DRY_RUN: dryRun ? "true" : "false",
      GITHUB_RUN_ID: "1",
      GITHUB_RUN_ATTEMPT: "1",
      GITHUB_STEP_SUMMARY: join(fixture.root, "summary"),
    })
    return { ...result, calls: readFileSync(calls, "utf8").split("\n").filter(Boolean) }
  }

  test.skipIf(POSIX_WORKFLOW_ONLY)(
    "#given a dry run and no reusable release-ci run #when pin-ci runs #then it creates no ref and dispatches nothing",
    () => {
      const fixture = createFixture()
      git(fixture, fixture.work, ["fetch", "-q", "origin"])

      const pinned = runPinCi(fixture, true)

      expect(pinned.status, pinned.text).toBe(0)
      expect(pinned.calls.filter((call) => call.includes("--method POST"))).toEqual([])
      expect(pinned.outputs.ci_run_id ?? "").toBe("")
      expect(pinned.outputs.ref_owned ?? "").toBe("")
    },
  )

  test.skipIf(POSIX_WORKFLOW_ONLY)(
    "#given a real release and no reusable release-ci run #when pin-ci runs #then it creates its ref and dispatches ci.yml",
    () => {
      const fixture = createFixture()
      git(fixture, fixture.work, ["fetch", "-q", "origin"])

      const pinned = runPinCi(fixture, false)

      expect(pinned.status, pinned.text).toBe(0)
      expect(pinned.calls.filter((call) => call.includes("--method POST")).length).toBe(2)
      expect(pinned.outputs.ci_run_id).toBe("99")
    },
  )

  // #16566 security read (N2): a hand-dispatched child (prepared_release_sha set) ignored dry_run and could tag and
  // publish. release-metadata refuses the combination, and every writing job depends on release-metadata.
  function needsClosure(name: string, seen = new Set<string>()): Set<string> {
    for (const parent of needsOf(name)) {
      if (seen.has(parent)) continue
      seen.add(parent)
      needsClosure(parent, seen)
    }
    return seen
  }

  test("#then every job that tags, publishes, releases or lands depends on release-metadata", () => {
    for (const name of [
      "tag-prepared-source",
      "publish-main",
      "publish-wrapper",
      "publish-platform",
      "release",
      "land-release-state",
    ])
      expect([...needsClosure(name)]).toContain("release-metadata")
  })

  test.skipIf(POSIX_WORKFLOW_ONLY)(
    "#given a tagged child dispatched with dry_run #when release-metadata starts #then it refuses before anything else runs",
    () => {
      const fixture = createFixture()
      const body = stepRun("release-metadata", "dry_run_child")
      const refused = run(fixture, body, { DRY_RUN: "true", PREPARED_RELEASE_SHA: fixture.pin })
      const child = run(fixture, body, { DRY_RUN: "false", PREPARED_RELEASE_SHA: fixture.pin })
      const parentDryRun = run(fixture, body, { DRY_RUN: "true", PREPARED_RELEASE_SHA: "" })

      expect(refused.status).not.toBe(0)
      expect(refused.text).toContain("dry_run")
      expect(child.status, child.text).toBe(0)
      expect(parentDryRun.status, parentDryRun.text).toBe(0)
      expect(job("release-metadata").steps.findIndex((step) => step.id === "dry_run_child")).toBeLessThan(
        job("release-metadata").steps.findIndex((step) => step.id === "version"),
      )
    },
  )

  test("#then the stamp returns to dev only after the release, and no job waits on that landing", () => {
    expect(needsOf("land-release-state")).toContain("release")
    const dependents = Object.keys(workflow.jobs).filter((name) => needsOf(name).includes("land-release-state"))
    expect(dependents).toEqual(["landing-alert"])
    const alertJob = job("landing-alert")
    expect(alertJob.if ?? "").toContain("needs.land-release-state.result == 'failure'")
    expect(alertJob.if ?? "").toContain("needs.land-release-state.result == 'cancelled'")
    expect(alertJob.permissions).toEqual({ issues: "write" })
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
      STAMP_SHA: stamped,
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
    const stamped = stamp(fixture, fixture.pin, "9.9.9")

    const pushed = run(fixture, stepRun("prepare-release-state", "release_branch"), {
      GH_TOKEN: "test-token",
      STAMP_SHA: stamped,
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

  test("#given a published stamp #when land-release-state runs #then it wakes the single writer without pushing or opening a PR", () => {
    const fixture = createFixture()
    const bin = join(fixture.root, "bin")
    const calls = join(fixture.root, "gh-calls")
    mkdirSync(bin)
    writeFileSync(
      join(bin, "gh"),
      `#!/bin/sh
echo "$*" >> "${calls}"
`,
      { mode: 0o755 },
    )
    const refs = () =>
      git(fixture, fixture.root, ["--git-dir", fixture.origin, "for-each-ref", "--format=%(refname) %(objectname)"])
    const before = refs()
    const jobSteps = job("land-release-state")
    expect(jobSteps.permissions).toEqual({ actions: "write" })
    const opened = run(fixture, stepRun("land-release-state", "wake"), { PATH: `${bin}:${process.env.PATH ?? ""}` })
    expect(opened.status, opened.text).toBe(0)
    expect(refs()).toBe(before)
    expect(readFileSync(calls, "utf8").trim()).toBe(
      "workflow run refresh-release-state.yml --repo owner/repo --ref dev",
    )
  })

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

  // #16566 review (P1): a tagged child runs the admission helper of its own tree, which is the pin's. A pin from before
  // #14818 requires the prepared source on dev and would refuse the stamp after the branch and tag exist, so the parent
  // runs that helper first. The fixture is the helper as it shipped at bbeb979cf0, verbatim.
  function runChildAdmission(fixture: Fixture, pin: string, stamped: string) {
    return run(fixture, stepRun("generate-release-state", "child_admission"), {
      PIN: pin,
      STAMP: stamped,
      LAZYCODEX_ONLY: "false",
    })
  }

  function pinWithHelper(fixture: Fixture, helper: string): string {
    mkdirSync(join(fixture.seed, ".github", "scripts"), { recursive: true })
    git(fixture, fixture.seed, ["checkout", "-q", "dev"])
    const pin = commit(fixture, fixture.seed, ".github/scripts/release-source-admission.sh", helper, "pin with helper")
    git(fixture, fixture.seed, ["push", "-q", "origin", "dev", "dev:master", "--force"])
    git(fixture, fixture.work, ["fetch", "-q", "origin"])
    return pin
  }

  test("#given a pin whose admission helper predates #14818 #when its child's admission is checked before any write #then the parent refuses and names the baseline", () => {
    const fixture = createFixture()
    const pin = pinWithHelper(fixture, readFileSync(preChangeAdmissionPath, "utf8"))
    const stamped = stamp(fixture, pin, "9.9.9")
    moveDev(fixture)
    git(fixture, fixture.work, ["fetch", "-q", "origin"])

    const checked = runChildAdmission(fixture, pin, stamped)

    expect(checked.status).not.toBe(0)
    expect(checked.text).toContain("its tagged child would refuse this stamp")
  })

  test("#given a pin whose admission helper admits an off-dev stamp #when its child's admission is checked #then it passes", () => {
    const fixture = createFixture()
    const pin = pinWithHelper(fixture, readFileSync(admissionPath, "utf8"))
    const stamped = stamp(fixture, pin, "9.9.9")
    moveDev(fixture)
    git(fixture, fixture.work, ["fetch", "-q", "origin"])

    const checked = runChildAdmission(fixture, pin, stamped)

    expect(checked.status, checked.text).toBe(0)
  })

  // #16640 review (P1): a LazyCodex-only release tags its pin as-is, and the child runs that pin's own helper. A pin from
  // before #16640 ships a helper that refuses every LazyCodex-only call, so the parent must run it before any tag exists.
  // The fixture is the helper as it shipped at e499403bd5, verbatim.
  function runLazycodexChildAdmission(fixture: Fixture, pin: string) {
    return run(fixture, stepRun("generate-release-state", "child_admission"), {
      PIN: pin,
      STAMP: pin,
      LAZYCODEX_ONLY: "true",
    })
  }

  test("#then the child admission check also runs for a LazyCodex-only release, which prepares no stamp to push", () => {
    const check = job("generate-release-state").steps.find((step) => step.id === "child_admission")
    expect(check?.if ?? "").toContain("inputs.lazycodex_only == true")
  })

  test("#given a LazyCodex-only pin whose own helper refuses pinned LazyCodex releases (before #16640) #when its child's admission is checked #then the parent refuses before any tag and names why", () => {
    const fixture = createFixture()
    const pin = pinWithHelper(fixture, readFileSync(prePinnedLazycodexAdmissionPath, "utf8"))

    const checked = runLazycodexChildAdmission(fixture, pin)

    expect(checked.status).not.toBe(0)
    expect(checked.text).toContain("cannot admit a pinned LazyCodex-only release")
  })

  test("#given a LazyCodex-only pin whose helper admits pinned LazyCodex releases #when its child's admission is checked #then it passes", () => {
    const fixture = createFixture()
    const pin = pinWithHelper(fixture, readFileSync(admissionPath, "utf8"))

    const checked = runLazycodexChildAdmission(fixture, pin)

    expect(checked.status, checked.text).toBe(0)
  })

  test("#then the child admission check runs before the release branch is written, on dry runs too", () => {
    // Admission runs in the keyless generation job; prepare-release-state, which writes the branch, needs it (#16569).
    expect(job("generate-release-state").steps.map((step) => step.id)).toContain("child_admission")
    expect(needsOf("prepare-release-state")).toContain("generate-release-state")
    expect(job("prepare-release-state").steps.map((step) => step.id)).toContain("release_branch")
    const check = job("generate-release-state").steps.find((step) => step.id === "child_admission")
    expect(check?.if ?? "").not.toContain("dry_run")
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

/**
 * #16412 / LEAD ruling: every release, LazyCodex-only included, proves its commit by a completed full CI run at that
 * exact commit (pin-ci dispatches it). No route may prove platforms through another commit's dev push run.
 */
describe.skipIf(POSIX_WORKFLOW_ONLY)("publish.yml pins LazyCodex-only releases too (#16412)", () => {
  const GATE_STUBS = [
    'wait_for_ci() { echo "waited $*" >> "$CALLS"; }',
    "retry_gh() { echo 1; }",
    'node() { echo "node $*" >> "$CALLS"; }',
    'git() { case "$1" in checkout) ;; rev-parse) echo "0000000000000000000000000000000000000001" ;; *) command git "$@" ;; esac; }',
    "",
  ].join("\n")

  function gateTail(): string {
    const body = stepRun("gate-reuse", "source_ci")
    const anchor = body.indexOf('wait_for_ci "$SOURCE_SHA" "push"')
    const start = body.lastIndexOf('if [ -n "$SOURCE_SHA" ]; then', anchor)
    if (anchor < 0 || start < 0) throw new Error("gate-reuse source_ci no longer waits on the pin")
    return GATE_STUBS + body.slice(start)
  }

  test("#then pin-ci dispatches the full run for LazyCodex-only too, and the stamp check skips it", () => {
    expect(job("pin-ci").if ?? "").not.toContain("lazycodex_only")
    expect(job("verify-exact-pinned-stamp").if ?? "").toContain("inputs.lazycodex_only != true")
  })

  test("#given a LazyCodex-only release with a source_sha on dev #when admitted #then it is admitted", () => {
    const fixture = createFixture()
    const admitted = runAdmission(fixture, { SOURCE_SHA: fixture.pin, LAZYCODEX_ONLY: "true" })
    expect(admitted.status, admitted.text).toBe(0)
    expect(admitted.outputs.admitted).toBe(fixture.pin)
  })

  test("#given a LazyCodex-only release without source_sha #when admitted #then it refuses", () => {
    const fixture = createFixture()
    const admitted = runAdmission(fixture, { SOURCE_SHA: "", LAZYCODEX_ONLY: "true" })
    expect(admitted.status).not.toBe(0)
    expect(admitted.text).toContain("source_sha")
  })

  test("#given a LazyCodex-only child #when its prepared source is the pin itself #then it is admitted, and any other commit is refused", () => {
    const fixture = createFixture()
    const moved = moveDev(fixture)
    git(fixture, fixture.work, ["fetch", "-q", "origin"])
    const ok = runAdmission(fixture, {
      SOURCE_SHA: fixture.pin,
      LAZYCODEX_ONLY: "true",
      PREPARED_RELEASE_SHA: fixture.pin,
      GITHUB_SHA: fixture.pin,
    })
    expect(ok.status, ok.text).toBe(0)
    const other = runAdmission(fixture, {
      SOURCE_SHA: fixture.pin,
      LAZYCODEX_ONLY: "true",
      PREPARED_RELEASE_SHA: moved,
      GITHUB_SHA: moved,
    })
    expect(other.status).not.toBe(0)
  })

  test("#given dev moved past the pin #when a LazyCodex-only release is prepared #then it releases the pin, not dev's head", () => {
    const fixture = createFixture()
    moveDev(fixture)
    const body = stepRun("generate-release-state", "prepare")
    const cut = body.indexOf("CURRENT_VERSION=")
    const prepared = run(fixture, `curl() { printf '404'; }\n${body.slice(0, cut)}`, {
      VERSION: "9.9.9",
      OMO_AI_VERSION: "9.9.9",
      SOURCE_SHA: fixture.pin,
      PREPARED_RELEASE_SHA: "",
      LAZYCODEX_ONLY: "true",
      GITHUB_SHA: fixture.pin,
    })
    expect(prepared.status, prepared.text).toBe(0)
    expect(prepared.outputs.release_sha).toBe(fixture.pin)
  })

  test("#given a child with no source_sha #when the gate judges its prepared source #then it refuses instead of trusting another commit's push run", () => {
    const fixture = createFixture()
    const calls = join(fixture.root, "calls")
    writeFileSync(calls, "")
    const result = run(fixture, gateTail(), {
      SOURCE_SHA: "",
      PREPARED_RELEASE_SHA: "a".repeat(40),
      CALLS: calls,
      REPOSITORY: "owner/repo",
      GITHUB_STEP_SUMMARY: "/dev/null",
    })
    expect(result.status).not.toBe(0)
    expect(readFileSync(calls, "utf8")).not.toContain("waited")
  })

  test("#given a LazyCodex-only child whose prepared source is its pin #when the gate judges it #then the pin's own full run decides and no stamp check runs", () => {
    const fixture = createFixture()
    const calls = join(fixture.root, "calls")
    writeFileSync(calls, "")
    const pin = "b".repeat(40)
    const result = run(fixture, gateTail(), {
      SOURCE_SHA: pin,
      PREPARED_RELEASE_SHA: pin,
      CALLS: calls,
      REPOSITORY: "owner/repo",
      GITHUB_STEP_SUMMARY: "/dev/null",
    })
    expect(result.status, result.text).toBe(0)
    const log = readFileSync(calls, "utf8")
    expect(log).toContain(`waited ${pin} push`)
    expect(log).not.toContain("node")
  })
})

// Release admission runs the actual guard and workflow against real merge and squash histories.
describe.skipIf(POSIX_WORKFLOW_ONLY)("source history Senpi pin", () => {
  function runGuard(f: Fixture, inputs: Record<string, string>, gitMode: "missing" | "slow" | "real" = "real") {
    const bin = join(f.root, "bin")
    mkdirSync(bin)
    symlinkSync(process.execPath, join(bin, "bun"))
    if (gitMode === "real") {
      const path = Bun.which("git")
      if (!path) throw new Error("fixture requires git")
      symlinkSync(path, join(bin, "git"))
    } else if (gitMode === "slow") {
      writeFileSync(join(bin, "git"), '#!/bin/sh\nif [ "$1" = fetch ]; then exec /bin/sleep 5; fi\necho false\n', {
        mode: 0o755,
      })
      writeFileSync(join(f.work, "bunfig.toml"), 'preload = ["./clock.js"]\n')
      writeFileSync(
        join(f.work, "clock.js"),
        `
        const timeout = AbortSignal.timeout.bind(AbortSignal)
        AbortSignal.timeout = ms => timeout(ms === 120_000 ? 100 : ms)
      `,
      )
    }
    const step = job("release-metadata").steps.find((item) => item.name === "Log and guard the shipped Senpi pin")
    if (!step?.run) throw new Error("missing pin guard step")
    return run(f, `export PATH="$BIN"\n${step.run}`, { ...inputs, BIN: bin })
  }

  test.each([
    ["missing", "git command not found"],
    ["failed", "source history fetch failed"],
    ["slow", "source history fetch exceeded 120 seconds"],
  ] as const)("#given %s Git #when fetching #then refuse with the specific cause", (scenario, reason) => {
    const f = createFixture()
    symlinkSync(import.meta.dir, join(f.work, "script"), "dir")
    const source = scenario === "failed" ? "1".repeat(40) : f.pin
    const result = runGuard(f, { PIN_GUARD_SOURCE_SHA: source }, scenario === "failed" ? "real" : scenario)
    expect(result.status, result.text).toBe(1)
    expect(result.text).toContain(`::error::pin guard: ${reason}; release refused`)
  })

  test.each([
    ["later dev merge", "cut", 0],
    ["empty contained pin", "empty", 1],
    ["rollback after contained pin", "rollback", 1],
    ["deliberate lower pin merged later", "lower", 0],
    ["skewed dates put an ancestor ahead of its descendant", "skew", 0],
    ["rollback after squash pin", "squash", 1],
    ["body-only mention", "mention", 0],
    ["no pins", "none", 0],
    ["an initialized submodule has an unreachable remote", "submodule", 0],
    ["incomplete history", "shallow", 1],
  ] as const)("#given %s #when releasing #then only source history decides", (_name, scenario, status) => {
    const f = createFixture()
    const manifest = (version: string) => JSON.stringify({ devDependencies: { "@code-yeongyu/senpi": version } })
    const cut = commit(f, f.seed, "package.json", manifest("2026.12.30-2"), "cut")
    git(f, f.seed, ["switch", "-qc", "pin"])
    commit(f, f.seed, "package.json", manifest("2026.12.30-3"), "engine bump")
    git(f, f.seed, ["switch", "-q", "dev"])
    const title = "chore(deps): pin Senpi 2026.12.30-3"
    git(f, f.seed, ["merge", "-q", "--no-ff", "pin", "-m", `Merge pull request #12 from owner/pin\n\n${title}`])
    const merged = git(f, f.seed, ["rev-parse", "HEAD"])
    const rollback = commit(f, f.seed, "package.json", manifest("2026.12.30-2"), "rollback")
    git(f, f.seed, ["switch", "-qc", "lower", merged])
    commit(f, f.seed, "package.json", manifest("2026.12.30-2"), "deliberate step back")
    git(f, f.seed, ["switch", "-q", "--detach", merged])
    git(f, f.seed, [
      "merge",
      "-q",
      "--no-ff",
      "lower",
      "-m",
      "Merge pull request #13 from owner/lower\n\nchore(deps): pin Senpi 2026.12.30-2",
    ])
    const lower = git(f, f.seed, ["rev-parse", "HEAD"])
    git(f, f.seed, ["switch", "-q", "--detach", cut])
    git(f, f.seed, ["merge", "-q", "--squash", "pin"])
    git(f, f.seed, ["commit", "-q", "-m", `${title} (#12)`])
    const squash = commit(f, f.seed, "package.json", manifest("2026.12.30-2"), "rollback squash pin")
    git(f, f.seed, ["switch", "-q", "--detach", cut])
    const mention = commit(
      f,
      f.seed,
      "note",
      "note",
      `docs: investigate\n\n${title}\nMerge pull request #99 from owner/pin`,
    )
    git(f, f.seed, ["switch", "-qc", "empty", cut])
    git(f, f.seed, ["commit", "-q", "--allow-empty", "-m", "empty pin"])
    git(f, f.seed, ["switch", "-q", "--detach", cut])
    git(f, f.seed, ["merge", "-q", "--no-ff", "empty", "-m", `Merge pull request #16931 from owner/empty\n\n${title}`])
    const empty = git(f, f.seed, ["rev-parse", "HEAD"])
    let skew = lower
    if (scenario === "skew") {
      const dated = (parents: string[], date: string, message: string) => {
        const result = spawnSync(
          "git",
          [
            "-c",
            "user.email=t@t",
            "-c",
            "user.name=t",
            "commit-tree",
            `${lower}^{tree}`,
            ...parents.flatMap((parent) => ["-p", parent]),
            "-m",
            message,
          ],
          {
            cwd: f.seed,
            encoding: "utf8",
            env: env(f, f.seed, { GIT_AUTHOR_DATE: date, GIT_COMMITTER_DATE: date }),
          },
        )
        expect(result.status, result.stderr).toBe(0)
        return result.stdout.trim()
      }
      const descendant = dated([merged], "2000-01-01T00:00:00Z", "pin Senpi 2026.12.30-2 (#13)")
      skew = dated([merged, descendant], "2040-01-01T00:00:00Z", "join release branch")
    }
    let submodule = cut
    if (scenario === "submodule") {
      git(f, f.seed, ["switch", "-q", "--detach", cut])
      commit(
        f,
        f.seed,
        ".gitmodules",
        `[submodule "dep"]\n\tpath = dep\n\turl = file://${f.root}/unreachable\n`,
        "submodule metadata",
      )
      git(f, f.seed, ["update-index", "--add", "--cacheinfo", `160000,${cut},dep`])
      git(f, f.seed, ["commit", "-qm", "submodule link"])
      submodule = git(f, f.seed, ["rev-parse", "HEAD"])
    }
    const source = { cut, empty, rollback, lower, skew, squash, mention, submodule, none: cut, shallow: merged }[
      scenario
    ]
    git(f, f.seed, ["push", "-q", "origin", `${merged}:refs/heads/dev`, `${source}:refs/tags/v9.9.9`])
    git(f, f.root, ["--git-dir", f.origin, "config", "uploadpack.allowFilter", "true"])
    removeTreeSync(f.work)
    git(f, f.root, ["clone", "-q", "--depth", "1", "--branch", "v9.9.9", `file://${f.origin}`, f.work])
    symlinkSync(import.meta.dir, join(f.work, "script"), "dir")
    const inputs = {
      PIN_GUARD_SOURCE_SHA: source,
      // The old guard consumes the latest dev title even when the source predates it.
      PIN_GUARD_LAST_PIN_TITLE: title,
    }
    if (scenario !== "shallow") git(f, f.work, ["fetch", "-q", "--unshallow", "origin", source])
    const direct = run(f, "bun script/senpi-pin-guard.ts release", inputs)
    expect(direct.status, direct.text).toBe(status)
    if (scenario === "shallow") return
    // Start shallow again to exercise the workflow's history fetch as well as the CLI.
    git(f, f.work, ["fetch", "-q", "--depth", "1", "origin", source])
    if (scenario === "submodule") {
      git(f, f.work, ["clone", "-q", f.origin, "dep"])
      git(f, join(f.work, "dep"), ["remote", "set-url", "origin", `file://${f.root}/unreachable`])
      git(f, f.work, ["submodule", "init"])
      git(f, f.work, ["config", "fetch.recurseSubmodules", "true"])
    }
    const result = runGuard(f, inputs)
    expect(result.status, result.text).toBe(status)
    if (status === 1) expect(result.text).toContain("older than")
    if (scenario === "submodule") {
      const recursive = run(f, 'git fetch --no-tags --filter=tree:0 origin "$PIN_GUARD_SOURCE_SHA"', inputs)
      expect(recursive.status, recursive.text).not.toBe(0)
    }
  })
})
