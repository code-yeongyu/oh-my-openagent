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

const MAX_WAIVED_PAIRS = 30

const pairKey = (job, test) => `${job}\u0000${test}`

function failedSteps(job) {
  return (Array.isArray(job.steps) ? job.steps : [])
    .filter((step) => step?.conclusion === "failure")
    .map((step) => step.name)
}

// required: the reports the failed steps write; a missing one means a step stopped before its tests reported.
function sideProblems(job, side, label, sha, run, required) {
  if (!side) return [`${label} run ${run} has no JUnit evidence for ${job}`]
  if (side.problem) return [`${label} run ${run}: ${side.problem}`]
  const problems = []
  if (!Array.isArray(side.reports) || side.reports.length === 0)
    return [`${label} run ${run} has no JUnit report for ${job}`]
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

// bun's summaries from each failed step's own log section on. A file or describe callback that throws while loading
// prints " N error(s)" there and leaves no JUnit trace at all, so every block counts: a summary a test prints can only
// add a refusal, never hide one. A test may also print a "##[group]Run" line, which can only push bun's own block into
// a later section, so the errors of every later section count too (a later passing bun step reports none: bun exits 1
// on any error). Fewer blocks than the step's reports means bun stopped before summarising. A step's section is the
// n-th with its header, n counting the steps of that side's own run that ran before it with the same header; a log
// with another number of such sections than ran steps (a printed duplicate header) is refused.
function summaryProblems(job, side, label, run, header, required, record) {
  if (!Array.isArray(side.log?.steps)) return [`${label} run ${run} has no job log evidence for ${job}`]
  if (!Array.isArray(side.ranSteps)) return [`${label} run ${run} has no step list for ${job}`]
  const problems = []
  for (const [step, reports] of required) {
    const sectionIndexes = side.log.steps.flatMap((entry, index) => (entry.step === header(step) ? [index] : []))
    const ranWithHeader = side.ranSteps.filter((other) => header(other) === header(step))
    if (sectionIndexes.length !== ranWithHeader.length) {
      problems.push(
        `${label} run ${run}: ${sectionIndexes.length} log sections headed '${header(step)}' for ${ranWithHeader.length} steps that ran in ${job}`,
      )
      continue
    }
    const at = sectionIndexes[ranWithHeader.indexOf(step)]
    const blocks = at === undefined ? [] : (side.log.steps[at]?.blocks ?? [])
    if (blocks.length < reports.length) {
      problems.push(
        `${label} run ${run}: ${blocks.length} bun summaries for ${reports.length} reports in step ${step} of ${job}`,
      )
      continue
    }
    const errors = side.log.steps
      .slice(at)
      .reduce((sum, entry) => sum + entry.blocks.reduce((total, block) => total + block.errors, 0), 0)
    for (const block of blocks)
      record.push(
        `${label} ${step}: Ran ${block.ran} tests across ${block.files} files, ${block.fail} fail, ${block.errors} error(s)`,
      )
    if (errors > 0)
      problems.push(`${label} run ${run}: bun reported ${errors} error(s) outside any test case in ${job} (${step} on)`)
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
      problems.push(
        `job ${name} failed outside its test steps (${(outside.length ? outside : ["no step"]).join(", ")})`,
      )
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
    // GitHub heads each step's log section "Run <first line of its script>"; two steps may share it (the macOS shards).
    const steps = workflow?.jobs?.[declared.get(name)?.id]?.steps ?? []
    const header = (step) => {
      const run = steps.find((entry) => entry.name === step)?.run ?? ""
      return `Run ${
        run
          .split("\n")
          .find((line) => line.trim() !== "")
          ?.trim() ?? ""
      }`
    }
    const byStep = failed.map((step) => [step, tableJobs[name].steps[step]])
    const record = []
    const jobProblems = [
      ...summaryProblems(name, sides.release, "release CI", "under judgement", header, byStep, record),
      ...summaryProblems(name, sides.base, "base", waiver.baseRun, header, byStep, record),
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
