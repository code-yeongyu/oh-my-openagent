#!/usr/bin/env bun
import { execFileSync } from "node:child_process"
import { parseArgs } from "node:util"
import { parsePrs } from "./release-emergency.mjs"

// One command for the emergency route of publish.yml (#15779, docs/reference/release-process.md "Emergency release"):
// publish the last release tag plus merged fix PRs. It checks what it can locally, dispatches publish.yml on dev with
// the emergency inputs and prints the run, so an agent never assembles the inputs by hand. The workflow repeats every
// check (role, base, picks, the published tree's delta) before anything is built; these only fail faster.
//
//   bun script/emergency-release.ts --prs 15700[,15701] --reason "<why>" --incident <issue url> [--base v5.1.89]

const DEFAULT_REPO = "code-yeongyu/oh-my-openagent"
const INCIDENT_RE = /^https:\/\/github\.com\/[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+\/issues\/\d+$/
const TAG_RE = /^v\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?$/

export type PullRequestState = { readonly merged: boolean; readonly state: string; readonly base: string }

export type EmergencyPlanInput = {
  readonly prs?: string
  readonly reason?: string
  readonly incident?: string
  readonly base?: string
  readonly version?: string
  readonly repo: string
  readonly pullRequest: (number: number) => PullRequestState
  readonly tagExists: (tag: string) => boolean
}

export function planEmergencyDispatch(input: EmergencyPlanInput): { refusals: string[]; args: string[] } {
  const refusals: string[] = []
  let numbers: number[] = []
  try {
    numbers = parsePrs(input.prs)
  } catch (error) {
    refusals.push(error instanceof Error ? error.message : String(error))
  }
  for (const number of numbers) {
    const pr = input.pullRequest(number)
    if (!pr.merged) refusals.push(`#${number} is ${pr.state}; merge it to dev first`)
    else if (pr.base !== "dev") refusals.push(`#${number} was merged into ${pr.base}, not dev`)
  }
  if (!input.reason?.trim())
    refusals.push("--reason is required: one line on why this cannot wait for a normal release")
  if (!INCIDENT_RE.test(input.incident ?? "")) {
    refusals.push("--incident must be an issue URL like https://github.com/code-yeongyu/oh-my-openagent/issues/123")
  }
  if (input.base) {
    if (!TAG_RE.test(input.base)) refusals.push(`--base ${input.base} is not a release tag like v5.1.89`)
    else if (!input.tagExists(input.base)) refusals.push(`--base ${input.base} does not exist on ${input.repo}`)
  }
  const args = ["workflow", "run", "publish.yml", "--repo", input.repo, "--ref", "dev", "-f", "bump=patch"]
  args.push("-f", `emergency_prs=${numbers.join(",")}`, "-f", `emergency_reason=${input.reason ?? ""}`)
  args.push("-f", `emergency_incident=${input.incident ?? ""}`)
  if (input.base) args.push("-f", `emergency_base_tag=${input.base}`)
  if (input.version) args.push("-f", `version=${input.version}`)
  return { refusals, args }
}

function main(): void {
  const { values } = parseArgs({
    options: {
      prs: { type: "string" },
      reason: { type: "string" },
      incident: { type: "string" },
      base: { type: "string" },
      version: { type: "string" },
      repo: { type: "string", default: DEFAULT_REPO },
      help: { type: "boolean", short: "h", default: false },
    },
  })
  if (values.help) {
    process.stdout.write(
      'Usage: bun script/emergency-release.ts --prs <n>[,<n>] --reason "<why>" --incident <issue url> [--base <tag>] [--version <x.y.z>] [--repo owner/name]\n',
    )
    return
  }
  const repo = values.repo ?? DEFAULT_REPO
  const gh = (args: string[]) => execFileSync("gh", args, { encoding: "utf8" })
  const { refusals, args } = planEmergencyDispatch({
    ...values,
    repo,
    pullRequest: (number) => {
      const pr = JSON.parse(gh(["api", `repos/${repo}/pulls/${number}`]))
      return { merged: pr.merged === true, state: String(pr.state), base: String(pr.base.ref) }
    },
    tagExists: (tag) => {
      try {
        gh(["api", `repos/${repo}/git/ref/tags/${tag}`])
        return true
      } catch {
        return false
      }
    },
  })
  if (refusals.length > 0) {
    for (const refusal of refusals) process.stderr.write(`emergency: ${refusal}\n`)
    throw new Error(`${refusals.length} problem(s); nothing was dispatched`)
  }
  const since = new Date(Date.now() - 5_000).toISOString()
  gh(args)
  const runs: Array<{ databaseId: number; url: string; createdAt: string; displayTitle: string }> = JSON.parse(
    gh([
      "run",
      "list",
      "--repo",
      repo,
      "--workflow",
      "publish.yml",
      "--event",
      "workflow_dispatch",
      "--limit",
      "10",
      "--json",
      "databaseId,url,createdAt,displayTitle",
    ]),
  )
  // Newest first: the first emergency run created since the dispatch is this one.
  const run = runs.find((entry) => entry.createdAt >= since && entry.displayTitle.endsWith(" emergency"))
  process.stdout.write(
    run
      ? `dispatched: ${run.url}\nwatch: gh run watch ${run.databaseId} --repo ${repo}\n`
      : `dispatched; find the run with: gh run list --repo ${repo} --workflow publish.yml --limit 3\n`,
  )
}

if (import.meta.main) {
  try {
    main()
  } catch (error) {
    process.stderr.write(`emergency: ${error instanceof Error ? error.message : String(error)}\n`)
    process.exitCode = 1
  }
}
