// Whether a red dev head is really broken (#16906): its failed jobs run once more, and only a failure that comes back
// reverts a merge. Pure: auto-revert.ts passes the failed jobs of both attempts.

/** A job that failed by itself, with the tests it reported as failed; none when it failed before or outside a test. */
export type FailedJob = { readonly job: string; readonly tests: readonly string[] }

/** bun's name for a failure outside a named test, such as a failed hook: it says nothing without its job. */
const UNNAMED = "(unnamed)"

/** The failed tests of a job log, in order, once each. */
export function failedTests(log: string): readonly string[] {
  // oxlint-disable-next-line no-control-regex -- job logs carry colour codes.
  const plain = log.replace(/\u001b\[[\d;]*m/g, "")
  const names = [...plain.matchAll(/^(?:\S+Z )?\(fail\) (.+?)(?: \[[\d.]+m?s\])?\r?$/gm)].flatMap(
    ([, name]) => name ?? [],
  )
  return [...new Set(names)]
}

/**
 * The failure both attempts share: a test by its name, on whichever job, or else a job that failed both times without
 * a named test (typecheck, lint, compile). Undefined when nothing came back.
 */
export function repeatedFailure(first: readonly FailedJob[], second: readonly FailedJob[]): string | undefined {
  const named = (job: FailedJob) => job.tests.filter((name) => name !== UNNAMED)
  const before = new Set(first.flatMap(named))
  return (
    second.flatMap(named).find((name) => before.has(name)) ??
    second.find((job) =>
      first.some(
        (other) =>
          other.job === job.job &&
          (job.tests.length === 0
            ? other.tests.length === 0
            : [job, other].every((one) => one.tests.includes(UNNAMED))),
      ),
    )?.job
  )
}

/**
 * The latest attempt before `attempt` in which a job failed. An attempt can end red without one: the watchdog cancels it
 * before a machine starts, or every runner that failed left no log.
 */
export function earlierFailure(
  attempt: number,
  failedJobs: (attempt: number) => readonly FailedJob[],
): { readonly attempt: number; readonly jobs: readonly FailedJob[] } | undefined {
  for (let earlier = attempt - 1; earlier >= 1; earlier -= 1) {
    const jobs = failedJobs(earlier)
    if (jobs.length > 0) return { attempt: earlier, jobs }
  }
  return undefined
}

export function describeFailures(jobs: readonly FailedJob[]): string {
  return (
    jobs.map(({ job, tests }) => (tests.length === 0 ? job : `${job}: ${tests.join(", ")}`)).join("; ") ||
    "no job by itself"
  )
}
