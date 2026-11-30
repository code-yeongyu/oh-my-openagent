#!/usr/bin/env node
// Cancels the queued and running pull-request runs of a pull request that was just closed or merged. Per-PR concurrency
// only replaces a run when a newer event for the same PR arrives, so without this a closed PR's runs keep their hosted
// and InstaBox slots until they finish.
import { pathToFileURL } from "node:url"

const PULL_REQUEST_EVENTS = new Set(["pull_request", "pull_request_target"])
const UNFINISHED = ["queued", "in_progress", "waiting", "pending", "requested"]

export function runsToCancel(runs, { number, headRef, headRepo, selfRunId }) {
  return runs.filter(
    (run) =>
      run.id !== selfRunId &&
      PULL_REQUEST_EVENTS.has(run.event) &&
      run.head_branch === headRef &&
      run.head_repository?.full_name === headRepo &&
      (run.pull_requests ?? []).every((pr) => pr.number === number),
  )
}

async function github(path, init = {}) {
  const response = await fetch(`https://api.github.com/repos/${process.env.GITHUB_REPOSITORY}${path}`, {
    ...init,
    headers: { authorization: `Bearer ${process.env.GH_TOKEN}`, accept: "application/vnd.github+json" },
  })
  if (!response.ok && response.status !== 409) throw new Error(`${init.method ?? "GET"} ${path}: ${response.status}`)
  return response.status === 202 || response.status === 409 ? null : response.json()
}

async function main() {
  const pr = {
    number: Number(process.env.PR_NUMBER),
    headRef: process.env.HEAD_REF,
    headRepo: process.env.HEAD_REPO,
    selfRunId: Number(process.env.GITHUB_RUN_ID),
  }
  const runs = []
  for (const status of UNFINISHED) {
    const query = new URLSearchParams({ branch: pr.headRef, status, per_page: "100" })
    runs.push(...(await github(`/actions/runs?${query}`)).workflow_runs)
  }
  const targets = runsToCancel(runs, pr)
  for (const run of targets) await github(`/actions/runs/${run.id}/cancel`, { method: "POST" })
  console.log(
    `cancelled ${targets.length} run(s) of #${pr.number}: ${targets.map((run) => `${run.name} ${run.id}`).join(", ") || "none"}`,
  )
}

if (process.argv[1] !== undefined && import.meta.url === pathToFileURL(process.argv[1]).href) await main()
