/// <reference types="bun-types" />

import { afterEach, describe, expect, test } from "bun:test"
import { spawnSync } from "node:child_process"
import { copyFileSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { evaluate } from "../test-support/github-expression"
import { removeTreeSync } from "../test-support/remove-tree"
import { hermeticGitEnv, POSIX_WORKFLOW_ONLY, runWorkflowBash, writeHermeticGitConfig } from "./fixtures/workflow-shell"

/**
 * #16569: the release body is the stamp's CHANGELOG section. generate-release-state checks it on the stamp it bundles,
 * before any key job. verify-release-notes checks the pushed source again, but a dry run pushes no stamp: its
 * release_sha is empty and the checkout fell back to the dispatch commit, which never carries the new section, so every
 * fresh-stamp dry run failed there (run 49338099415). A real run keeps that check and fails closed.
 */

type Step = { id?: string; name?: string; if?: string; run?: string }
type Job = { if?: string; steps?: Step[] }

const workflow = Bun.YAML.parse(
  readFileSync(new URL("../.github/workflows/publish.yml", import.meta.url), "utf8").replace(/\r\n/g, "\n"),
) as { jobs: Record<string, Job> }

function job(name: string): Job {
  const found = workflow.jobs[name]
  if (!found) throw new Error(`publish.yml has no job ${name}`)
  return found
}

function stepIndex(jobName: string, id: string): number {
  const index = (job(jobName).steps ?? []).findIndex((step) => step.id === id)
  if (index < 0) throw new Error(`publish.yml ${jobName} has no step id=${id}`)
  return index
}

const generate = "generate-release-state"
const notesStep = (job(generate).steps ?? [])[stepIndex(generate, "stamp_notes")] as Step

describe("release notes are checked on the stamp (#16569)", () => {
  test("#then generate-release-state checks the notes on every fresh stamp, before it bundles it", () => {
    expect(notesStep.if).toBe("steps.prepare.outputs.needs_push == 'true'")
    expect(notesStep.run).toContain('bun run script/print-release-notes.ts "$VERSION" > /dev/null')
    expect(stepIndex(generate, "stamp_notes")).toBeGreaterThan(stepIndex(generate, "prepare"))
    expect(stepIndex(generate, "stamp_notes")).toBeLessThan(stepIndex(generate, "stamp_bundle"))
  })

  test("#then verify-release-notes skips only a dry run without a pushed stamp, and a real run always checks", () => {
    expect(job("verify-release-notes").if).toContain(
      "(inputs.dry_run != true || needs.prepare-release-state.outputs.release_sha != '')",
    )
  })

  test("#then no package is published unless that check succeeded", () => {
    const github = { repository: "code-yeongyu/oh-my-openagent", event_name: "workflow_dispatch" }
    const inputs = { prepared_release_sha: "a".repeat(40), skip_platform: false, lazycodex_only: false }
    const ready = [
      "shipped-runner-guard",
      "gate-reuse",
      "preflight-trust",
      "release-metadata",
      "prepare-release-state",
      "tag-prepared-source",
      "release-pool",
      "verify-release-notes",
    ]
    for (const result of ["success", "failure", "skipped", "cancelled"]) {
      const needs = {
        ...Object.fromEntries(ready.map((name) => [name, { result: "success" }])),
        "verify-release-notes": { result },
      }
      expect(evaluate(job("publish-platform").if, { github, inputs, needs }), result).toBe(result === "success")
      expect(
        evaluate(job("publish-platform").if, { github, inputs: { ...inputs, prepared_release_sha: "" }, needs }),
      ).toBe(false)
    }
    expect(job("publish-platform").if).toContain("needs.verify-release-notes.result == 'success'")
  })
})

describe.skipIf(POSIX_WORKFLOW_ONLY)("the stamp notes step on a real tree (#16569)", () => {
  const roots: string[] = []
  afterEach(() => {
    for (const root of roots.splice(0)) removeTreeSync(root)
  })

  function stampRepo(changelog: string) {
    const root = mkdtempSync(join(tmpdir(), "omo-stamp-notes-"))
    roots.push(root)
    const repo = join(root, "repo")
    mkdirSync(join(repo, "script"), { recursive: true })
    for (const file of ["print-release-notes.ts", "changelog-release-notes.ts", "release-notes-budget.ts"]) {
      copyFileSync(new URL(`./${file}`, import.meta.url), join(repo, "script", file))
    }
    writeFileSync(join(repo, "CHANGELOG.md"), changelog)
    const gitConfig = join(root, "gitconfig")
    writeHermeticGitConfig(gitConfig, "[user]\n\tname = t\n\temail = t@example.com\n")
    const env = hermeticGitEnv({ tempDir: join(root, "tmp"), home: root, gitConfig })
    const git = (...args: string[]) => {
      const result = spawnSync("git", args, { cwd: repo, env, encoding: "utf8" })
      if (result.status !== 0) throw new Error(`git ${args.join(" ")}: ${result.stderr}`)
      return result.stdout.trim()
    }
    git("init", "-q")
    git("add", "-A")
    git("commit", "-qm", "release: v1.2.3")
    const script = join(root, "step.sh")
    writeFileSync(script, notesStep.run ?? "")
    const run = (stampSha: string) =>
      runWorkflowBash(root, script, {
        cwd: repo,
        encoding: "utf8",
        env: { ...env, VERSION: "1.2.3", STAMP_SHA: stampSha },
      })
    return { head: git("rev-parse", "HEAD"), run }
  }

  test("#given a stamp with the version's section #when checked #then it passes", () => {
    const { head, run } = stampRepo("# Changelog\n\n## [1.2.3] - 2026-12-14\n\n- A change.\n")
    const result = run(head)
    expect(result.stderr).toBe("")
    expect(result.status).toBe(0)
    expect(result.stdout).toContain(`Stamp ${head} carries the release notes for 1.2.3.`)
  })

  test("#given a stamp without the version's section #when checked #then it fails before the bundle", () => {
    const { head, run } = stampRepo("# Changelog\n\n## [1.2.2] - 2026-12-13\n\n- Older.\n")
    const result = run(head)
    expect(result.status).not.toBe(0)
    expect(result.stderr).toContain("changelog has no section for 1.2.3")
  })

  test("#given HEAD is not the generated stamp #when checked #then it refuses", () => {
    const { run } = stampRepo("# Changelog\n\n## [1.2.3] - 2026-12-14\n\n- A change.\n")
    const result = run("0".repeat(40))
    expect(result.status).not.toBe(0)
    expect(result.stdout + result.stderr).toContain("HEAD is not the generated stamp")
  })
})
