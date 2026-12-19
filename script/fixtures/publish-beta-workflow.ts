import { mkdtempSync, readFileSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { z } from "zod"
import { hermeticBashEnv, runWorkflowBash } from "./workflow-shell"

const workflowText = readFileSync(new URL("../../.github/workflows/publish.yml", import.meta.url), "utf8").replace(
  /\r\n/g,
  "\n",
)
const Step = z.object({
  id: z.string().optional(),
  name: z.string().optional(),
  if: z.string().optional(),
  run: z.string().optional(),
  env: z.record(z.string(), z.unknown()).optional(),
})
const Job = z.object({
  needs: z.union([z.string(), z.array(z.string())]).optional(),
  if: z.string().optional(),
  uses: z.string().optional(),
  with: z.record(z.string(), z.unknown()).optional(),
  permissions: z.record(z.string(), z.string()).optional(),
  concurrency: z
    .union([z.string(), z.object({ group: z.string(), "cancel-in-progress": z.boolean().optional() })])
    .optional(),
  outputs: z.record(z.string(), z.string()).optional(),
  steps: z.array(Step).default([]),
})
export const workflow = z
  .object({
    on: z.object({
      workflow_dispatch: z.object({ inputs: z.record(z.string(), z.object({ type: z.string() }).passthrough()) }),
      workflow_run: z.object({
        workflows: z.array(z.string()),
        types: z.array(z.string()),
        branches: z.array(z.string()),
      }),
      schedule: z.array(z.object({ cron: z.string() })),
    }),
    jobs: z.record(z.string(), Job),
  })
  .parse(Bun.YAML.parse(workflowText))

export function job(name: string): z.infer<typeof Job> {
  const found = workflow.jobs[name]
  if (!found) throw new Error(`publish.yml has no job ${name}`)
  return found
}

export function step(jobName: string, id: string): z.infer<typeof Step> & { run: string } {
  const found = job(jobName).steps.find((candidate) => candidate.id === id)
  if (!found?.run) throw new Error(`publish.yml ${jobName} has no step id=${id}`)
  return { ...found, run: found.run }
}

export function needsOf(name: string): readonly string[] {
  const needs = job(name).needs
  return needs === undefined ? [] : typeof needs === "string" ? [needs] : needs
}

export const REPO_ROOT = new URL("../..", import.meta.url).pathname

/** Cases for a stubbed gh: use the real CI filter, never the SHA of the event that woke the selector. */
export function devHeadReads(head: string, ci: object | null = { status: "completed", conclusion: "success" }): string {
  const runs = JSON.stringify({ workflow_runs: ci === null ? [] : [ci] })
  return `"api repos/code-yeongyu/oh-my-openagent/commits/dev --jq .sha") printf '%s\\n' "${head}" ;;
    *"actions/workflows/ci.yml/runs?event=push&head_sha=\${HEAD_SHA:-${head}}&branch=dev&per_page=1 --jq "*) printf '%s' '${runs}' | jq -r "\${@: -1}" ;;`
}

type StepRun = {
  status: number
  text: string
  outputs: Record<string, string>
  calls: string
  summary: string
}

/** Runs `body` after `stubs` in a fresh directory; `roots` collects it for the caller's cleanup. */
export function runStep(roots: string[], body: string, env: Record<string, string>, stubs = "", cwd?: string): StepRun {
  const root = mkdtempSync(join(tmpdir(), "publish-beta-"))
  roots.push(root)
  const output = join(root, "output")
  const calls = join(root, "calls")
  const summary = join(root, "summary")
  for (const file of [output, calls, summary]) writeFileSync(file, "")
  const script = join(root, "step.sh")
  writeFileSync(script, `${stubs}\n${body}`)
  const result = runWorkflowBash(root, script, {
    cwd: cwd ?? root,
    encoding: "utf8",
    timeout: 20_000,
    env: hermeticBashEnv(join(root, "tmp"), {
      ...env,
      GITHUB_OUTPUT: output,
      CALLS: calls,
      GITHUB_STEP_SUMMARY: summary,
    }),
  })
  const outputs: Record<string, string> = {}
  for (const line of readFileSync(output, "utf8").split("\n")) {
    const i = line.indexOf("=")
    if (i > 0) outputs[line.slice(0, i)] = line.slice(i + 1)
  }
  return {
    status: result.status ?? -1,
    text: `${result.stdout}${result.stderr}`,
    outputs,
    calls: readFileSync(calls, "utf8"),
    summary: readFileSync(summary, "utf8"),
  }
}
