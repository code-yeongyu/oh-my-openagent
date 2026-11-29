// The post-merge queue as plain data (#15542): every landed dev head is queued once, runs on one box, and settles with a
// verdict. Nothing here touches a box, git or GitHub, so a restart that reloads this state loses no head.

export type Verdict = "success" | "failure" | "error"
export type ReportedState = "pending" | Verdict

export interface Running {
  readonly sha: string
  readonly box: string
  readonly startedAt: number
}

export interface Finished {
  readonly sha: string
  readonly verdict: Verdict
  readonly description: string
  readonly targetUrl: string | null
  readonly at: number
}

export interface WatcherState {
  readonly lastSeen: string | null
  readonly queue: readonly string[]
  readonly running: readonly Running[]
  readonly finished: readonly Finished[]
  readonly reported: Readonly<Record<string, string>>
}

export const emptyState: WatcherState = { lastSeen: null, queue: [], running: [], finished: [], reported: {} }

const finishedKept = 200

function known(state: WatcherState, sha: string): boolean {
  return (
    state.queue.includes(sha) ||
    state.running.some((run) => run.sha === sha) ||
    state.finished.some((done) => done.sha === sha)
  )
}

export function enqueueLanded(state: WatcherState, head: string, landed: readonly string[]): WatcherState {
  const fresh = landed.filter((sha, index) => landed.indexOf(sha) === index && !known(state, sha))
  return { ...state, lastSeen: head, queue: [...state.queue, ...fresh] }
}

export function assignBoxes(
  state: WatcherState,
  boxes: readonly string[],
  now: number,
): { readonly state: WatcherState; readonly starts: readonly Running[] } {
  const busy = new Set(state.running.map((run) => run.box))
  const free = boxes.filter((box) => !busy.has(box))
  const starts = free
    .slice(0, state.queue.length)
    .map((box, index) => ({ sha: state.queue[index] ?? "", box, startedAt: now }))
  return {
    state: { ...state, queue: state.queue.slice(starts.length), running: [...state.running, ...starts] },
    starts,
  }
}

export function requeue(state: WatcherState, sha: string): WatcherState {
  if (!state.running.some((run) => run.sha === sha)) return state
  return { ...state, running: state.running.filter((run) => run.sha !== sha), queue: [sha, ...state.queue] }
}

export function settle(
  state: WatcherState,
  sha: string,
  verdict: Verdict,
  description: string,
  targetUrl: string | null,
  now: number,
): WatcherState {
  const finished = [...state.finished, { sha, verdict, description, targetUrl, at: now }].slice(-finishedKept)
  const kept = new Set([...state.queue, ...state.running.map((run) => run.sha), ...finished.map((done) => done.sha)])
  const reported = Object.fromEntries(Object.entries(state.reported).filter(([key]) => kept.has(key)))
  return { ...state, running: state.running.filter((run) => run.sha !== sha), finished, reported }
}

export interface DesiredStatus {
  readonly sha: string
  readonly state: ReportedState
  readonly description: string
  readonly targetUrl: string | null
}

const reportKey = (status: DesiredStatus): string => `${status.state}|${status.description}`

export function unreportedStatuses(state: WatcherState): readonly DesiredStatus[] {
  const desired: DesiredStatus[] = [
    ...state.queue.map((sha) => ({ sha, state: "pending" as const, description: "queued", targetUrl: null })),
    ...state.running.map((run) => ({
      sha: run.sha,
      state: "pending" as const,
      description: "running",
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
