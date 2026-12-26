import { afterEach, describe, expect, test } from "bun:test"
import { mkdirSync, mkdtempSync, realpathSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { dirname, join } from "node:path"
import { removeTreeSync } from "../test-support/remove-tree"
import { hermeticBashEnv, POSIX_WORKFLOW_ONLY, runWorkflowBash } from "./fixtures/workflow-shell"
import { jobSteps, readWorkflow, stepAt } from "./keychain-helper-workflow.test-support"

const roots: string[] = []
afterEach(() => {
  for (const root of roots.splice(0)) removeTreeSync(root)
})

const BUN_STUB = `#!/bin/bash
echo "folder=$(basename "$PWD")"
echo "head=$(git rev-parse HEAD)"
echo "script=$(cat "$1")"
`

function runGateStep(file: string, job: string, stepName: string, gateScripts: string[]) {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "pr-gate-folder-")))
  roots.push(root)
  const checkout = join(root, "checkout")
  const put = (path: string, text: string, mode?: number) => {
    mkdirSync(dirname(path), { recursive: true })
    writeFileSync(path, text, { mode })
  }
  put(join(root, "bin/bun"), BUN_STUB, 0o755)
  mkdirSync(checkout, { recursive: true })
  const env = hermeticBashEnv(join(root, "tmp"), {
    HOME: root,
    PATH: `${join(root, "bin")}:${process.env.PATH ?? ""}`,
    GIT_CONFIG_NOSYSTEM: "1",
    BASE_REF: "dev",
    CHANGELOG_GATE_BASE_REF: "dev",
  })
  const bash = (body: string) => {
    const script = join(root, "step.sh")
    put(script, body)
    const result = runWorkflowBash(root, script, { cwd: checkout, env, encoding: "utf8" })
    if (result.status !== 0) throw new Error(`${result.stdout}${result.stderr}`)
    return result.stdout
  }
  const commit = (label: string) => {
    for (const name of gateScripts) put(join(checkout, "script", name), label)
    bash(`git add -A && git -c user.name=t -c user.email=t@example.com commit -qm ${label}`)
  }
  bash('git init -q --bare "$HOME/origin.git" && git init -q -b dev && git remote add origin "$HOME/origin.git"')
  commit("base")
  bash("git push -q origin dev && git fetch -q origin && git checkout -qb pr")
  commit("pull-request")
  const { run } = stepAt(jobSteps(readWorkflow(file), job), stepName).value
  if (!run) throw new Error(`step "${stepName}" in ${file} runs nothing`)
  return { output: bash(run), head: bash("git rev-parse HEAD").trim() }
}

describe.skipIf(POSIX_WORKFLOW_ONLY)("pull request gates from the base branch", () => {
  test.each([
    [
      "changelog-gate.yml",
      "changelog-gate",
      "Check this PR's changelog fragment",
      "changelog-gate-base",
      ["check-pr-changelog.ts", "release-pr-marker.ts"],
    ],
    [
      "pin-guard.yml",
      "pin-guard",
      "Check the PR diff and any Senpi pin it names",
      "pin-guard-base",
      ["senpi-pin-guard.ts"],
    ],
  ])(
    "%s runs the base branch's gate in its own folder, on the pull request's commit",
    (file, job, stepName, folder, scripts) => {
      const { output, head } = runGateStep(file, job, stepName, scripts)
      expect(output.trim().split("\n")).toEqual([`folder=${folder}`, `head=${head}`, "script=base"])
    },
  )
})
