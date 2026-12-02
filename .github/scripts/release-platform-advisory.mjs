// macOS/Windows release CI reds are advisory: Q's standing rule (2026-12-01) is that a red platform test is handled
// after the release, not by blocking it. The release push proof accepts a run in which a contract platform job failed
// only in its named test steps, and a status job that only aggregates such jobs (no tracking issue: Q's 12-01 rule
// abolished them; dev's full-matrix push runs and auto-revert are the net). A platform job that failed outside its test
// steps (setup, install, build), timed out or was cancelled is not advisory and refuses; every Linux job and check must
// still pass.
// Pure: every input is data the caller already read.
//
// table     release-proof-contract.json platformAdvisory: { jobs: { <job>: [test step] }, aggregates: { <job>: [step] } }
// declared  materializeWorkflow(ci.yml): Map<job name, { id, needs, steps }>
// jobs      Map<job name, Jobs API job> of the judged run attempt

function failedSteps(job) {
  return (Array.isArray(job.steps) ? job.steps : [])
    .filter((step) => step?.conclusion === "failure")
    .map((step) => step.name)
}

function failedOnlyIn(job, allowed) {
  if (!job || job.status !== "completed" || job.conclusion !== "failure") return false
  const failed = failedSteps(job)
  return failed.length > 0 && failed.every((step) => allowed.has(step))
}

/**
 * Returns { advisory: string[] (platform jobs whose red is advisory), aggregates: Set<job>, failable: Map<job, Set<step>> }.
 * A job absent from `failable` is judged by the ordinary proof.
 */
export function judgePlatformAdvisory({ table, declared, jobs }) {
  const advisory = []
  const aggregates = new Set()
  const failable = new Map()
  for (const [name, steps] of Object.entries(table?.jobs ?? {})) {
    const allowed = new Set(steps)
    if (!failedOnlyIn(jobs.get(name), allowed)) continue
    advisory.push(name)
    failable.set(name, allowed)
  }
  for (const [name, steps] of Object.entries(table?.aggregates ?? {})) {
    const allowed = new Set(steps)
    if (!failedOnlyIn(jobs.get(name), allowed)) continue
    const needs = declared.get(name)?.needs ?? []
    const covered = [...declared].filter(([, entry]) => needs.includes(entry.id)).map(([needed]) => needed)
    const blocking = covered.filter((needed) => {
      const result = jobs.get(needed)
      return !(result?.status === "completed" && result.conclusion === "success") && !failable.has(needed)
    })
    if (covered.some((needed) => failable.has(needed)) && blocking.length === 0) {
      aggregates.add(name)
      failable.set(name, allowed)
    }
  }
  return { advisory, aggregates, failable }
}
