/// <reference types="bun-types" />

import { afterEach, describe, expect, test } from "bun:test"
import { spawnSync } from "node:child_process"
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { z } from "zod"
import { removeTreeSync } from "../test-support/remove-tree"
import { hermeticGitEnv, POSIX_WORKFLOW_ONLY, runWorkflowBash, writeHermeticGitConfig } from "./fixtures/workflow-shell"

/**
 * #16666: admission refuses a pin that does not contain origin/master, because a stable release fast-forwards master to
 * its tag. A beta and a LazyCodex-only release never push master (publish.yml's mirror step skips both), so while a stable
 * release's stamp is on master but not yet landed on dev, they must still be admitted. Betas 49055480187 and 49066384846
 * were refused exactly there. These cases run the real helper and step bodies against a history where master is the
 * unlanded stamp of a stable release.
 */

const workflowText = readFileSync(new URL("../.github/workflows/publish.yml", import.meta.url), "utf8").replace(
  /\r\n/g,
  "\n",
)
const Step = z.object({
  id: z.string().optional(),
  run: z.string().optional(),
  env: z.record(z.string(), z.unknown()).optional(),
})
const Job = z.object({ steps: z.array(Step).default([]) })
const jobs = z.object({ jobs: z.record(z.string(), Job) }).parse(Bun.YAML.parse(workflowText)).jobs
const admissionPath = new URL("../.github/scripts/release-source-admission.sh", import.meta.url).pathname
const preFixAdmission = readFileSync(
  new URL("./fixtures/release-source-admission.before-16666.sh", import.meta.url),
  "utf8",
)

function step(jobName: string, id: string): z.infer<typeof Step> {
  const found = jobs[jobName]?.steps.find((candidate) => candidate.id === id)
  if (!found?.run) throw new Error(`publish.yml ${jobName} has no step id=${id} with a run block`)
  return found
}

const roots: string[] = []
afterEach(() => {
  for (const root of roots.splice(0)) removeTreeSync(root, { maxRetries: 10, retryDelay: 200 })
})

/** dev holds the pin; master is a stable release's stamp on top of an older dev commit, not yet landed on dev. */
function masterAheadOfDev(helper?: string) {
  const root = mkdtempSync(join(tmpdir(), "admission-master-"))
  roots.push(root)
  const origin = join(root, "origin.git")
  const seed = join(root, "seed")
  const work = join(root, "work")
  const gitConfig = join(root, "gitconfig")
  writeHermeticGitConfig(gitConfig, "")
  const git = (cwd: string, args: readonly string[]) => {
    const result = spawnSync("git", ["-c", "user.email=t@t", "-c", "user.name=t", ...args], {
      cwd,
      encoding: "utf8",
      env: hermeticGitEnv({ home: cwd, gitConfig, tempDir: join(root, "tmp"), extra: {} }),
    })
    if (result.status !== 0) throw new Error(`git ${args.join(" ")} failed: ${result.stderr}`)
    return result.stdout.trim()
  }
  const commit = (file: string, content: string, message: string) => {
    mkdirSync(join(seed, file, ".."), { recursive: true })
    writeFileSync(join(seed, file), content)
    git(seed, ["add", file])
    git(seed, ["commit", "-q", "-m", message])
    return git(seed, ["rev-parse", "HEAD"])
  }
  mkdirSync(join(root, "tmp"))
  git(root, ["init", "-q", "--bare", origin])
  git(root, ["init", "-q", "-b", "dev", seed])
  git(seed, ["remote", "add", "origin", origin])
  const base = commit("bundle.js", "base\n", "base")
  git(seed, ["checkout", "-q", "-b", "release/v9.9.8", base])
  commit("bundle.js", "stamped 9.9.8\n", "release: v9.9.8")
  git(seed, ["push", "-q", "origin", "release/v9.9.8:master"])
  git(seed, ["checkout", "-q", "dev"])
  const pin =
    helper === undefined
      ? commit("feature.js", "later dev merge\n", "later dev merge")
      : commit(".github/scripts/release-source-admission.sh", helper, "pin with helper")
  git(seed, ["push", "-q", "origin", "dev"])
  git(root, ["clone", "-q", origin, work])
  git(work, ["fetch", "-q", "origin", "+refs/heads/*:refs/remotes/origin/*"])
  git(work, ["checkout", "-q", "-B", `release/v9.9.9-source-state`, pin])
  const stamp = (() => {
    writeFileSync(join(work, "bundle.js"), "stamped 9.9.9\n")
    git(work, ["add", "bundle.js"])
    git(work, ["commit", "-q", "-m", "release: v9.9.9"])
    return git(work, ["rev-parse", "HEAD"])
  })()
  const run = (body: string, extra: Record<string, string>) => {
    const script = join(root, `step-${Math.random().toString(36).slice(2)}.sh`)
    writeFileSync(script, body)
    const result = runWorkflowBash(root, script, {
      cwd: work,
      encoding: "utf8",
      timeout: 20_000,
      env: hermeticGitEnv({
        home: work,
        gitConfig,
        tempDir: join(root, "tmp"),
        extra: { RUNNER_TEMP: join(root, "tmp"), ...extra },
      }),
    })
    return { status: result.status ?? -1, text: `${result.stdout}${result.stderr}` }
  }
  const tag = (name: string, sha: string) => git(work, ["tag", "-f", name, sha])
  return { pin, stamp, run, tag }
}

function admit(history: ReturnType<typeof masterAheadOfDev>, extra: Record<string, string>) {
  return history.run(`source "${admissionPath}"\nadmit_release_source\n`, {
    SOURCE_SHA: history.pin,
    LAZYCODEX_ONLY: "",
    PREPARED_RELEASE_SHA: "",
    GITHUB_SHA: "",
    RELEASE_CHANNEL: "",
    ...extra,
  })
}

describe.skipIf(POSIX_WORKFLOW_ONLY)(
  "admission while a stable release's stamp is on master but not on dev (#16666)",
  () => {
    test("#given a beta pinned to dev #then it is admitted: a beta never fast-forwards master", () => {
      const history = masterAheadOfDev()

      const result = admit(history, { RELEASE_CHANNEL: "beta" })

      expect(result.status, result.text).toBe(0)
    })

    test("#given a LazyCodex-only release pinned to dev #then it is admitted: it never fast-forwards master", () => {
      const history = masterAheadOfDev()

      const result = admit(history, { LAZYCODEX_ONLY: "true", RELEASE_CHANNEL: "stable" })

      expect(result.status, result.text).toBe(0)
    })

    test.each(["stable", ""])(
      "#given a stable release (channel %j) with the same pin #then it is still refused",
      (channel) => {
        const history = masterAheadOfDev()

        const result = admit(history, { RELEASE_CHANNEL: channel })

        expect(result.status).not.toBe(0)
        expect(result.text).toContain("does not contain origin/master")
      },
    )

    test("#given a beta whose pin carries a helper from before #16666 #when the parent checks the child's admission #then it refuses and names master, not the prepared source", () => {
      const history = masterAheadOfDev(preFixAdmission)

      const result = history.run(step("generate-release-state", "child_admission").run ?? "", {
        PIN: history.pin,
        STAMP: history.stamp,
        LAZYCODEX_ONLY: "false",
        RELEASE_CHANNEL: "beta",
      })

      expect(result.status).not.toBe(0)
      expect(result.text).toContain("the admission helper its tagged child runs predates #16666")
      expect(result.text).not.toContain("requires the prepared source on dev")
    })

    test("#given a LazyCodex-only release whose pin carries a helper from before #16666 #when the parent checks the child's admission #then it refuses and names master", () => {
      const history = masterAheadOfDev(preFixAdmission)

      const result = history.run(step("generate-release-state", "child_admission").run ?? "", {
        PIN: history.pin,
        STAMP: history.pin,
        LAZYCODEX_ONLY: "true",
        RELEASE_CHANNEL: "stable",
      })

      expect(result.status).not.toBe(0)
      expect(result.text).toContain("the admission helper its tagged child runs predates #16666")
      expect(result.text).not.toContain("predates #16640")
    })

    test("#given a beta admitted while master is ahead #when it is promoted #then the promotion is refused before npm, the installer or the badge move", () => {
      const history = masterAheadOfDev()
      expect(admit(history, { RELEASE_CHANNEL: "beta" }).status).toBe(0)
      history.tag("v9.9.9", history.stamp)

      const result = history.run(step("promote", "master-ff").run ?? "", { VERSION: "9.9.9" })

      expect(result.status).not.toBe(0)
      expect(result.text).toContain(
        "does not contain origin/master, so its promotion could not fast-forward the master mirror",
      )
      const ids = (jobs["promote"]?.steps ?? []).map((candidate) => candidate.id ?? "")
      expect(ids.indexOf("master-ff")).toBeGreaterThanOrEqual(0)
      expect(ids.indexOf("master-ff")).toBeLessThan(ids.indexOf("move"))
    })

    test("#given a beta whose tag contains master #when it is promoted #then the check passes", () => {
      const history = masterAheadOfDev()
      history.tag("v9.9.8", "refs/remotes/origin/master")

      const result = history.run(step("promote", "master-ff").run ?? "", { VERSION: "9.9.8" })

      expect(result.status, result.text).toBe(0)
    })

    test("#then every admission call passes the release channel to the helper", () => {
      for (const [jobName, id] of [
        ["pin-ci", "pin"],
        ["gate-reuse", "source_ci"],
        ["generate-release-state", "child_admission"],
      ] as const) {
        const found = step(jobName, id)
        expect({ jobName, channel: found.env?.["RELEASE_CHANNEL"] }).toEqual({
          jobName,
          channel: "${{ inputs.channel }}",
        })
      }
    })
  },
)
