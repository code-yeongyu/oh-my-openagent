// One post-merge watcher tick (#15542): queue newly landed dev heads, settle finished box runs, start queued heads on free
// boxes, and bring every commit status up to date. Every outside effect goes through a port, and the state is saved after
// each transition, so a crash or restart between any two steps resumes from the last saved state without losing a head.
import {
  assignBoxes,
  enqueueLanded,
  markReported,
  requeue,
  settle,
  unreportedStatuses,
  type DesiredStatus,
  type Running,
  type Verdict,
  type WatcherState,
} from "./queue.ts"

export type RunProgress = { readonly kind: "running" } | { readonly kind: "done" } | { readonly kind: "lost" }

export interface RunReport {
  readonly failedSteps: readonly string[]
  readonly stepCount: number
  readonly summary: string
}

export interface WatcherPorts {
  readonly clock: { now(): number }
  readonly heads: {
    landedSince(lastSeen: string | null): Promise<{ readonly head: string; readonly landed: readonly string[] }>
    takeRequests(): Promise<readonly string[]>
    ackRequests(): Promise<void>
  }
  readonly boxes: {
    start(box: string, sha: string): Promise<void>
    poll(box: string, sha: string): Promise<RunProgress>
    collect(box: string, sha: string): Promise<RunReport>
    stop(box: string, sha: string): Promise<void>
    idle(box: string): Promise<void>
  }
  readonly statuses: { post(status: DesiredStatus): Promise<void> }
  readonly logs: { publish(sha: string, summary: string): Promise<string> }
  readonly store: { load(): Promise<WatcherState>; save(state: WatcherState): Promise<void> }
  readonly log: (line: string) => void
}

export interface WatcherConfig {
  readonly boxNames: readonly string[]
  readonly runTimeoutMs: number
}

function verdictOf(report: RunReport): { readonly verdict: Verdict; readonly description: string } {
  if (report.stepCount === 0) return { verdict: "error", description: "the suite recorded no steps" }
  if (report.failedSteps.length === 0)
    return { verdict: "success", description: `${report.stepCount} Linux steps passed` }
  const names = report.failedSteps.join(", ")
  const description = `${report.failedSteps.length}/${report.stepCount} failed: ${names}`
  return { verdict: "failure", description: description.length > 140 ? `${description.slice(0, 137)}...` : description }
}

export function createWatcher(ports: WatcherPorts, config: WatcherConfig) {
  let state: WatcherState | undefined

  const commit = async (next: WatcherState) => {
    state = next
    await ports.store.save(next)
  }

  const current = async (): Promise<WatcherState> => {
    state ??= await ports.store.load()
    return state
  }

  async function observeHeads() {
    const before = await current()
    const { head, landed } = await ports.heads.landedSince(before.lastSeen)
    const requested = await ports.heads.takeRequests()
    if (head === before.lastSeen && requested.length === 0) return
    await commit(enqueueLanded(before, head, [...landed, ...requested]))
    await ports.heads.ackRequests()
    ports.log(`dev at ${head}; queued ${landed.length} landed and ${requested.length} requested head(s)`)
  }

  async function finishRun(run: Running) {
    const report = await ports.boxes.collect(run.box, run.sha)
    const { verdict, description } = verdictOf(report)
    const targetUrl = await ports.logs.publish(run.sha, report.summary)
    await commit(settle(await current(), run.sha, verdict, description, targetUrl, ports.clock.now()))
    ports.log(`${run.sha} ${verdict}: ${description}`)
  }

  async function checkRun(run: Running) {
    const progress = await ports.boxes.poll(run.box, run.sha)
    if (progress.kind === "done") return finishRun(run)
    if (progress.kind === "lost") {
      await commit(requeue(await current(), run.sha))
      ports.log(`${run.sha} lost its run on ${run.box}; queued again`)
      return
    }
    if (ports.clock.now() - run.startedAt <= config.runTimeoutMs) return
    await ports.boxes.stop(run.box, run.sha)
    const minutes = Math.round(config.runTimeoutMs / 60_000)
    await commit(settle(await current(), run.sha, "error", `timed out after ${minutes} min`, null, ports.clock.now()))
    ports.log(`${run.sha} timed out on ${run.box}`)
  }

  async function startQueued() {
    const { state: next, starts } = assignBoxes(await current(), config.boxNames, ports.clock.now())
    if (starts.length === 0) return
    await commit(next)
    for (const run of starts) {
      try {
        await ports.boxes.start(run.box, run.sha)
        ports.log(`${run.sha} started on ${run.box}`)
      } catch (error) {
        await commit(requeue(await current(), run.sha))
        ports.log(`${run.sha} could not start on ${run.box}: ${String(error)}`)
      }
    }
  }

  async function idleFreeBoxes(busyBefore: ReadonlySet<string>) {
    const now = await current()
    if (now.queue.length > 0) return
    const busy = new Set(now.running.map((run) => run.box))
    for (const box of busyBefore) if (!busy.has(box)) await ports.boxes.idle(box)
  }

  async function reportStatuses() {
    for (const status of unreportedStatuses(await current())) {
      await ports.statuses.post(status)
      await commit(markReported(await current(), status))
    }
  }

  const attempt = async (what: string, step: () => Promise<void>) => {
    try {
      await step()
    } catch (error) {
      ports.log(`${what} failed: ${String(error)}`)
    }
  }

  return {
    state: current,
    async tick() {
      await attempt("reading dev", observeHeads)
      const busyBefore = new Set((await current()).running.map((run) => run.box))
      for (const run of (await current()).running) await attempt(`checking ${run.sha}`, () => checkRun(run))
      await attempt("starting queued heads", startQueued)
      await attempt("pausing idle boxes", () => idleFreeBoxes(busyBefore))
      await attempt("posting statuses", reportStatuses)
    },
  }
}
