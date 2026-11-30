// The post-merge queue as plain data (#15542): every landed dev head is queued once as `parts` work items, each part
// runs on one box, and the head settles with one verdict once every part reported. Nothing here touches a box, git or
// GitHub, so a restart that reloads this state loses no head.

export type Verdict = "success" | "failure" | "error"
export type ReportedState = "pending" | Verdict

export interface Work {
  readonly sha: string
  readonly part: number
}

export interface Running extends Work {
  readonly box: string
  readonly startedAt: number
}

export interface PartResult {
  readonly failedSteps: readonly string[]
  readonly stepCount: number
  readonly summary: string
}

export interface Finished {
  readonly sha: string
  readonly verdict: Verdict
  readonly description: string
  readonly targetUrl: string | null
  readonly queuedAt: number
  readonly at: number
}

export interface WatcherState {
  readonly lastSeen: string | null
  readonly parts: number
  readonly queue: readonly Work[]
  readonly running: readonly Running[]
  readonly results: Readonly<Record<string, Readonly<Record<string, PartResult>>>>
  readonly queuedAt: Readonly<Record<string, number>>
  readonly finished: readonly Finished[]
  readonly reported: Readonly<Record<string, string>>
  // A landed head that never started is covered by the newest queued head (it contains it) and takes that head's verdict.
  readonly covered: Readonly<Record<string, string>>
  // Requested heads (a release pin names them) always run their own parts.
  readonly pinned: readonly string[]
}

export const emptyState = (parts: number): WatcherState => ({
  lastSeen: null,
  parts,
  queue: [],
  running: [],
  results: {},
  queuedAt: {},
  finished: [],
  reported: {},
  covered: {},
  pinned: [],
})

const finishedKept = 200

function known(state: WatcherState, sha: string): boolean {
  return sha in state.queuedAt || state.finished.some((done) => done.sha === sha)
}

export function enqueueLanded(state: WatcherState, head: string, landed: readonly string[], now: number): WatcherState {
  const fresh = landed.filter((sha, index) => landed.indexOf(sha) === index && !known(state, sha))
  const work = fresh.flatMap((sha) => Array.from({ length: state.parts }, (_, index) => ({ sha, part: index + 1 })))
  const queuedAt = { ...state.queuedAt, ...Object.fromEntries(fresh.map((sha) => [sha, now])) }
  return { ...state, lastSeen: head, queue: [...state.queue, ...work], queuedAt }
}

export function pin(state: WatcherState, requested: readonly string[]): WatcherState {
  return { ...state, pinned: [...new Set([...state.pinned, ...requested])] }
}

/**
 * Runs only the newest queued head: every other queued head that has not started a part and is not pinned is covered by
 * `newest` and settles with its verdict, so a burst of merges costs one whole run instead of one per merge.
 */
export function coalesce(state: WatcherState, newest: string): WatcherState {
  if (!(newest in state.queuedAt)) return state
  const started = new Set([...state.running.map((run) => run.sha), ...Object.keys(state.results)])
  const superseded = Object.keys(state.queuedAt).filter(
    (sha) => sha !== newest && !started.has(sha) && !state.pinned.includes(sha),
  )
  if (superseded.length === 0) return state
  const gone = new Set(superseded)
  const covered = Object.fromEntries([
    ...Object.entries(state.covered).map(([sha, by]) => [sha, gone.has(by) ? newest : by]),
    ...superseded.map((sha) => [sha, newest]),
  ])
  return {
    ...state,
    queue: state.queue.filter((work) => !gone.has(work.sha)),
    queuedAt: Object.fromEntries(Object.entries(state.queuedAt).filter(([sha]) => !gone.has(sha))),
    covered,
  }
}

export function assignBoxes(
  state: WatcherState,
  boxes: readonly string[],
  now: number,
): { readonly state: WatcherState; readonly starts: readonly Running[] } {
  const busy = new Set(state.running.map((run) => run.box))
  const free = boxes.filter((box) => !busy.has(box))
  const starts = free.slice(0, state.queue.length).map((box, index) => {
    const work = state.queue[index] ?? { sha: "", part: 0 }
    return { sha: work.sha, part: work.part, box, startedAt: now }
  })
  return {
    state: { ...state, queue: state.queue.slice(starts.length), running: [...state.running, ...starts] },
    starts,
  }
}

const same = (a: Work, b: Work) => a.sha === b.sha && a.part === b.part

export function requeue(state: WatcherState, work: Work): WatcherState {
  if (!state.running.some((run) => same(run, work))) return state
  return {
    ...state,
    running: state.running.filter((run) => !same(run, work)),
    queue: [{ sha: work.sha, part: work.part }, ...state.queue],
  }
}

export function recordPart(state: WatcherState, work: Work, result: PartResult): WatcherState {
  const results = { ...state.results, [work.sha]: { ...state.results[work.sha], [String(work.part)]: result } }
  return { ...state, running: state.running.filter((run) => !same(run, work)), results }
}

export function partsDone(state: WatcherState, sha: string): readonly PartResult[] | null {
  const done = Object.values(state.results[sha] ?? {})
  return done.length === state.parts ? done : null
}

export function settle(
  state: WatcherState,
  sha: string,
  outcome: { readonly verdict: Verdict; readonly description: string; readonly targetUrl: string | null },
  now: number,
): WatcherState {
  const queuedAt = state.queuedAt[sha] ?? now
  const coveredHere = Object.keys(state.covered).filter((older) => state.covered[older] === sha)
  const coveredFinished = coveredHere.map((older) => ({
    sha: older,
    ...outcome,
    description: `covered by ${sha.slice(0, 10)}: ${outcome.description}`,
    queuedAt,
    at: now,
  }))
  const finished = [...state.finished, ...coveredFinished, { sha, ...outcome, queuedAt, at: now }].slice(-finishedKept)
  const covered = Object.fromEntries(Object.entries(state.covered).filter(([, by]) => by !== sha))
  const { [sha]: _results, ...results } = state.results
  const { [sha]: _queuedAt, ...pendingQueuedAt } = state.queuedAt
  const kept = new Set([...Object.keys(pendingQueuedAt), ...Object.keys(covered), ...finished.map((done) => done.sha)])
  const reported = Object.fromEntries(Object.entries(state.reported).filter(([key]) => kept.has(key)))
  return {
    ...state,
    queue: state.queue.filter((work) => work.sha !== sha),
    running: state.running.filter((run) => run.sha !== sha),
    results,
    queuedAt: pendingQueuedAt,
    finished,
    reported,
    covered,
    pinned: state.pinned.filter((pinnedSha) => pinnedSha !== sha),
  }
}

export interface DesiredStatus {
  readonly sha: string
  readonly state: ReportedState
  readonly description: string
  readonly targetUrl: string | null
}

const reportKey = (status: DesiredStatus): string => `${status.state}|${status.description}`

function pendingDescription(state: WatcherState, sha: string): string {
  const started = state.running.filter((run) => run.sha === sha).length
  const done = Object.keys(state.results[sha] ?? {}).length
  if (started === 0 && done === 0) return "queued"
  return `running: ${done}/${state.parts} parts done`
}

export function unreportedStatuses(state: WatcherState): readonly DesiredStatus[] {
  const desired: DesiredStatus[] = [
    ...Object.keys(state.queuedAt).map((sha) => ({
      sha,
      state: "pending" as const,
      description: pendingDescription(state, sha),
      targetUrl: null,
    })),
    ...Object.entries(state.covered).map(([sha, by]) => ({
      sha,
      state: "pending" as const,
      description: `superseded: covered by the run of ${by.slice(0, 10)}`,
      targetUrl: null,
    })),
    ...state.finished.map((done) => ({
      sha: done.sha,
      state: done.verdict,
      description: done.description,
      targetUrl: done.targetUrl,
    })),
  ]
  return desired.filter((status) => reportKey(status) !== state.reported[status.sha])
}

export function markReported(state: WatcherState, status: DesiredStatus): WatcherState {
  return { ...state, reported: { ...state.reported, [status.sha]: reportKey(status) } }
}
