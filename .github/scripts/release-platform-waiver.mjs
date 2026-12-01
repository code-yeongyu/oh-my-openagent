// Judges the LEAD-approved platform waiver of a release CI run (#15970): which failed macOS/Windows jobs, and which
// status jobs aggregating them, the release push proof may accept. Pure: every input is data the caller already read.
//
// table     release-proof-contract.json platformWaivers: { jobs: { <job>: { artifact, steps: { <step>: [report] } } },
//           aggregates: { <job>: [step] } }; each waivable step names every JUnit report it writes
// declared  materializeWorkflow(ci.yml): Map<job name, { id, needs, steps }>
// jobs      Map<job name, Jobs API job> of the judged run attempt
// waiver    { releaseSha, baseSha, baseRun, pairs: [{ job, test }] } from the admitted waiver comment
// evidence  { <job>: { release: Side, base: Side } }, Side = { reports: [{ name, commit, tests, failures, files }],
//           log: { steps } } | { problem }; log is bunSummaries() of that job's GitHub log
// workflow  parsed ci.yml of the judged run, for each step's "Run <first line>" log header

export const MAX_WAIVED_PAIRS = 30

const pairKey = (job, test) => `${job}\u0000${test}`

function failedSteps(job) {
  return (Array.isArray(job.steps) ? job.steps : []).filter((step) => step?.conclusion === "failure").map((step) => step.name)
}

// required: the reports the failed steps write; a missing one means a step stopped before its tests reported.
function sideProblems(job, side, label, sha, run, required) {
  if (!side) return [`${label} run ${run} has no JUnit evidence for ${job}`]
  if (side.problem) return [`${label} run ${run}: ${side.problem}`]
  const problems = []
  if (!Array.isArray(side.reports) || side.reports.length === 0) return [`${label} run ${run} has no JUnit report for ${job}`]
  const present = new Set(side.reports.map((report) => report.name))
  for (const name of required) {
    if (!present.has(name)) problems.push(`${label} run ${run} has no JUnit report ${name} for ${job}`)
  }
  for (const report of side.reports) {
    if (report.commit !== sha)
      problems.push(`${label} run ${run}'s report ${report.name} for ${job} is at '${report.commit}', not ${sha}`)
  }
  if (side.reports.reduce((sum, report) => sum + report.tests, 0) === 0)
    problems.push(`${label} run ${run}'s reports for ${job} ran no test`)
  return problems
}

// bun's summary for each report the failed steps wrote: in the step's own log section, the LAST block whose test count
// equals the report's (a summary a test prints into its output cannot stand in for bun's own). A file or describe
// callback that throws while loading prints " N error(s)" there and leaves no JUnit trace at all.
function summaryProblems(job, side, label, run, headers, required, record) {
  if (!Array.isArray(side.log?.steps)) return [`${label} run ${run} has no job log evidence for ${job}`]
  const problems = []
  for (const [step, reports] of required) {
    const blocks = side.log.steps.filter((entry) => entry.step === headers.get(step)).flatMap((entry) => entry.blocks)
    for (const name of reports) {
      const report = side.reports.find((entry) => entry.name === name)
      const block = blocks.filter((entry) => entry.ran === report?.tests).at(-1)
      if (!block) {
        problems.push(`${label} run ${run}: no bun summary for report ${name} of ${job} in its job log`)
        continue
      }
      record.push(`${label} ${name}: Ran ${block.ran} tests across ${block.files} files, ${block.fail} fail, ${block.errors} error(s)`)
      if (block.errors > 0)
        problems.push(`${label} run ${run}: bun reported ${block.errors} error(s) outside any test case in ${job} (${name})`)
    }
  }
  return problems
}

function failuresOf(side) {
  return new Set(side.reports.flatMap((report) => report.failures))
}

/**
 * Returns { waived: Map<job, test[]>, aggregates: Set<job>, failable: Map<job, Set<step>>, problems: string[] }.
 * A job or aggregate absent from `waived` and `aggregates` is judged by the ordinary proof, so any problem here refuses.
 */
export function judgePlatformWaiver({ table, declared, jobs, waiver, evidence, workflow }) {
  const problems = []
  const waived = new Map()
  const summaries = new Map()
  const aggregates = new Set()
  const failable = new Map()
  const tableJobs = table?.jobs ?? {}
  const tableAggregates = table?.aggregates ?? {}
  if (waiver.pairs.length > MAX_WAIVED_PAIRS)
    problems.push(`the waiver names ${waiver.pairs.length} job_test pairs; at most ${MAX_WAIVED_PAIRS} are accepted`)
  const byJob = new Map()
  for (const { job, test } of waiver.pairs) {
    if (!Object.hasOwn(tableJobs, job)) {
      problems.push(`the waiver names job ${job}, which is not a waivable macOS/Windows job`)
      continue
    }
    if (!byJob.has(job)) byJob.set(job, new Set())
    byJob.get(job).add(test)
  }
  for (const [name, tests] of byJob) {
    const job = jobs.get(name)
    if (!job || job.status !== "completed" || job.conclusion !== "failure") {
      problems.push(`stale waiver: job ${name} is ${job?.status ?? "absent"}/${job?.conclusion ?? "none"}, not failed`)
      continue
    }
    const allowed = new Set(Object.keys(tableJobs[name].steps))
    const failed = failedSteps(job)
    const outside = failed.filter((step) => !allowed.has(step))
    if (failed.length === 0 || outside.length > 0) {
      problems.push(`job ${name} failed outside its test steps (${(outside.length ? outside : ["no step"]).join(", ")})`)
      continue
    }
    const sides = evidence?.[name] ?? {}
    const required = failed.flatMap((step) => tableJobs[name].steps[step])
    const sideIssues = [
      ...sideProblems(name, sides.release, "release CI", waiver.releaseSha, "under judgement", required),
      ...sideProblems(name, sides.base, "base", waiver.baseSha, waiver.baseRun, required),
    ]
    if (sideIssues.length > 0) {
      problems.push(...sideIssues)
      continue
    }
    const now = failuresOf(sides.release)
    const before = failuresOf(sides.base)
    const steps = workflow?.jobs?.[declared.get(name)?.id]?.steps ?? []
    const headers = new Map(
      failed.map((step) => {
        const run = steps.find((entry) => entry.name === step)?.run ?? ""
        return [step, `Run ${run.split("\n").find((line) => line.trim() !== "")?.trim() ?? ""}`]
      }),
    )
    const byStep = failed.map((step) => [step, tableJobs[name].steps[step]])
    const record = []
    const jobProblems = [
      ...summaryProblems(name, sides.release, "release CI", "under judgement", headers, byStep, record),
      ...summaryProblems(name, sides.base, "base", waiver.baseRun, headers, byStep, record),
    ]
    // A file that throws while loading leaves no suite and no failure, so a file the base reported must still have one.
    // Compared across the job's reports together: a timed shard may move a file from one report to another.
    const filesOf = (side) =>
      new Set(side.reports.filter((report) => required.includes(report.name)).flatMap((report) => report.files ?? []))
    const releaseFiles = filesOf(sides.release)
    for (const file of filesOf(sides.base)) {
      if (!releaseFiles.has(file)) jobProblems.push(`job ${name}: file ${file} produced no JUnit suite`)
    }
    if (now.size === 0) jobProblems.push(`job ${name} failed but its JUnit reports record no failed test`)
    for (const test of now) {
      if (!tests.has(test)) jobProblems.push(`job ${name} fails ${test}, which the waiver does not name`)
    }
    for (const test of tests) {
      if (!now.has(test)) jobProblems.push(`stale waiver: ${name} :: ${test} no longer fails`)
      else if (!before.has(test)) jobProblems.push(`job ${name} :: ${test} did not fail in base run ${waiver.baseRun}`)
    }
    if (jobProblems.length > 0) {
      problems.push(...jobProblems)
      continue
    }
    waived.set(name, [...tests].sort())
    summaries.set(name, record)
    failable.set(name, allowed)
  }
  for (const [name, steps] of Object.entries(tableAggregates)) {
    const job = jobs.get(name)
    if (!job || job.status !== "completed" || job.conclusion !== "failure") continue
    const failed = failedSteps(job)
    const allowed = new Set(steps)
    if (failed.length === 0 || failed.some((step) => !allowed.has(step))) continue
    const needs = declared.get(name)?.needs ?? []
    const covered = [...declared].filter(([, entry]) => needs.includes(entry.id)).map(([needed]) => needed)
    const blocking = covered.filter((needed) => {
      const result = jobs.get(needed)
      return !(result?.status === "completed" && result.conclusion === "success") && !waived.has(needed)
    })
    if (covered.some((needed) => waived.has(needed)) && blocking.length === 0) {
      aggregates.add(name)
      failable.set(name, allowed)
    }
  }
  const seen = new Set()
  for (const { job, test } of waiver.pairs) {
    const key = pairKey(job, test)
    if (seen.has(key)) problems.push(`the waiver names ${job} :: ${test} twice`)
    seen.add(key)
  }
  return { waived, aggregates, failable, problems, summaries }
}
