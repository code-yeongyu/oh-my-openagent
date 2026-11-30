#!/usr/bin/env bun
// Rewrites .github/scripts/release-proof-contract.json from ci.yml: every job and step name the Jobs API will report, and
// the sha256 of the parsed definition, both computed by release-push-proof.mjs itself, so the contract and the check that
// reads it cannot disagree. allowedSkips stay hand-written (each skip carries a reason); an entry that names a job or step
// ci.yml no longer declares fails the update instead of being dropped. The diff is reviewed like any ci.yml change.
// usage: bun script/update-release-proof-contract.ts [--root <repo root>]

import { readFileSync, writeFileSync } from "node:fs"
import { join, resolve } from "node:path"

interface AllowedSkip {
  job: string
  steps?: string[]
  reason?: string
}

interface Contract {
  workflowSha256: string
  jobs: Record<string, string[]>
  allowedSkips?: AllowedSkip[]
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
  const stale = (contract.allowedSkips ?? []).flatMap((skip) => {
    const steps = jobs[skip.job]
    if (!steps) return [`allowedSkips names job ${skip.job}, which ci.yml no longer declares`]
    return (skip.steps ?? [])
      .filter((step) => !steps.includes(step))
      .map((step) => `allowedSkips names step ${step} of ${skip.job}, which ci.yml no longer declares`)
  })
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
