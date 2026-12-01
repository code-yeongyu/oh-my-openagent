#!/usr/bin/env bun
// Rewrites .github/scripts/release-proof-contract.json from ci.yml: every job and step name the Jobs API will report, and
// the sha256 of the parsed definition, both computed by release-push-proof.mjs itself, so the contract and the check that
// reads it cannot disagree. allowedSkips stay hand-written (each skip carries a reason); an entry that names a job or step
// ci.yml no longer declares fails the update instead of being dropped. platformWaivers (#15970) stay hand-written the
// same way. The diff is reviewed like any ci.yml change.
// usage: bun script/update-release-proof-contract.ts [--root <repo root>]

import { readFileSync, writeFileSync } from "node:fs"
import { join, resolve } from "node:path"

interface AllowedSkip {
  job: string
  steps?: string[]
  reason?: string
}

interface PlatformWaivers {
  jobs: Record<string, { artifact: string; steps: Record<string, string[]> }>
  aggregates: Record<string, string[]>
}

interface Contract {
  workflowSha256: string
  jobs: Record<string, string[]>
  allowedSkips?: AllowedSkip[]
  platformWaivers?: PlatformWaivers
}

function staleNames(owner: string, named: Record<string, string[]>, jobs: Record<string, string[]>): string[] {
  return Object.entries(named).flatMap(([job, stepsNamed]) => {
    const steps = jobs[job]
    if (!steps) return [`${owner} names job ${job}, which ci.yml no longer declares`]
    return stepsNamed
      .filter((step) => !steps.includes(step))
      .map((step) => `${owner} names step ${step} of ${job}, which ci.yml no longer declares`)
  })
}

interface ProofHelper {
  materializeWorkflow(workflow: unknown): Map<string, { steps: string[] }>
  workflowDefinitionSha256(workflow: unknown): string
}

export async function updateReleaseProofContract(root: string): Promise<{ jobs: number; workflowSha256: string }> {
  const helper = (await import(join(root, ".github/scripts/release-push-proof.mjs"))) as ProofHelper
  const workflow = Bun.YAML.parse(readFileSync(join(root, ".github/workflows/ci.yml"), "utf8").replace(/\r\n/g, "\n"))
  const contractPath = join(root, ".github/scripts/release-proof-contract.json")
  const contract = JSON.parse(readFileSync(contractPath, "utf8")) as Contract

  const jobs = Object.fromEntries([...helper.materializeWorkflow(workflow)].map(([name, job]) => [name, job.steps]))
  const waivers = contract.platformWaivers ?? { jobs: {}, aggregates: {} }
  const stale = [
    ...(contract.allowedSkips ?? []).flatMap((skip) =>
      staleNames("allowedSkips", { [skip.job]: skip.steps ?? [] }, jobs),
    ),
    ...staleNames(
      "platformWaivers",
      Object.fromEntries(Object.entries(waivers.jobs).map(([job, entry]) => [job, Object.keys(entry.steps)])),
      jobs,
    ),
    ...staleNames("platformWaivers", waivers.aggregates, jobs),
  ]
  if (stale.length > 0) throw new Error(stale.join("\n"))

  const workflowSha256 = helper.workflowDefinitionSha256(workflow)
  writeFileSync(contractPath, `${JSON.stringify({ ...contract, workflowSha256, jobs }, null, 2)}\n`)
  return { jobs: Object.keys(jobs).length, workflowSha256 }
}

if (import.meta.main) {
  const rootFlag = process.argv.indexOf("--root")
  const root = resolve(rootFlag === -1 ? join(import.meta.dir, "..") : (process.argv[rootFlag + 1] ?? ""))
  const { jobs, workflowSha256 } = await updateReleaseProofContract(root)
  console.log(`release-proof-contract.json: ${jobs} jobs, workflowSha256 ${workflowSha256}`)
}
