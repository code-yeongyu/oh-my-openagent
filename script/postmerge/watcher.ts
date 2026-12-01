// One post-merge watcher tick (#15542): queue newly landed dev heads (each as `parts` work items), record finished parts,
// settle a head once all its parts reported, start queued parts on free boxes, pause every box whose part ended, and
// bring every commit status up to date. Every outside effect goes through a port, and the state is saved after each
// transition, so a crash or restart between any two steps resumes from the last saved state without losing a head.
import {
  assignBoxes,
  coalesce,
  enqueueLanded,
  pin,
  markReported,
  partsDone,
  recordPart,
  requeue,
  settle,
  unreportedStatuses,
  type DesiredStatus,
  type PartResult,
  type Running,
  type Verdict,
  type WatcherState,
} from "./queue.ts"

export type RunProgress = { readonly kind: "running" } | { readonly kind: "done" } | { readonly kind: "lost" }

export interface RunTarget {
  readonly sha: string
  readonly part: number
  readonly parts: number
}

export interface WatcherPorts {
  readonly clock: { now(): number }
  readonly heads: {
    landedSince(lastSeen: string | null): Promise<{ readonly head: string; readonly landed: readonly string[] }>
    takeRequests(): Promise<readonly string[]>
    ackRequests(): Promise<void>
  }
  readonly boxes: {
    start(box: string, target: RunTarget): Promise<void>
    poll(box: string, target: RunTarget): Promise<RunProgress>
    collect(box: string, target: RunTarget): Promise<PartResult>
    stop(box: string, target: RunTarget): Promise<void>
    idle(box: string): Promise<void>
  }
  readonly statuses: { post(status: DesiredStatus): Promise<void> }
  readonly logs: { publish(sha: string, summary: string): Promise<string> }
  readonly store: { load(): Promise<WatcherState>; save(state: WatcherState): Promise<void> }
  readonly fleet: { runningBoxes(): Promise<number> }
  readonly log: (line: string) => void
}

export interface WatcherConfig {
  readonly boxNames: readonly string[]
  readonly parts: number
  readonly runTimeoutMs: number
  // While the account runs at least `busyFleetRunning` boxes, start parts only up to `busyFleetBoxes` running here.
  readonly busyFleetRunning: number
  readonly busyFleetBoxes: number
}

function verdictOf(results: readonly PartResult[]): { readonly verdict: Verdict; readonly description: string } {
  const stepCount = results.reduce((sum, result) => sum + result.stepCount, 0)
  const failed = results.flatMap((result) => result.failedSteps)
  if (results.some((result) => result.stepCount === 0))
    return { verdict: "error", description: "a part recorded no steps" }
  if (failed.length === 0) return { verdict: "success", description: `${stepCount} Linux steps passed` }
  const description = `${failed.length}/${stepCount} failed: ${failed.join(", ")}`
  return { verdict: "failure", description: description.length > 140 ? `${description.slice(0, 137)}...` : description }
}

export function createWatcher(ports: WatcherPorts, config: WatcherConfig) {
  let state: WatcherState | undefined
  let fleetBusy = false
  const target = (run: Running): RunTarget => ({ sha: run.sha, part: run.part, parts: config.parts })
  const label = (run: Running) => `${run.sha} part ${run.part}/${config.parts}`

  const commit = async (next: WatcherState) => {
    state = next
    await ports.store.save(next)
  }

  const current = async (): Promise<WatcherState> => {
    state ??= await ports.store.load()
    if (state.parts !== config.parts)
      throw new Error(`the state was queued with ${state.parts} parts, the watcher runs ${config.parts}`)
    return state
  }

  async function observeHeads() {
    const before = await current()
    const { head, landed } = await ports.heads.landedSince(before.lastSeen)
    const requested = await ports.heads.takeRequests()
    if (head === before.lastSeen && requested.length === 0) return
    const queued = enqueueLanded(pin(before, requested), head, [...landed, ...requested], ports.clock.now())
    await commit(coalesce(queued, head))
    await ports.heads.ackRequests()
    ports.log(`dev at ${head}; queued ${landed.length} landed and ${requested.length} requested head(s)`)
  }

  async function settleIfDone(sha: string) {
    const done = partsDone(await current(), sha)
    if (done === null) return
    const outcome = verdictOf(done)
    const summary = done.map((result, index) => `# part ${index + 1}/${config.parts}\n\n${result.summary}`).join("\n\n")
    const targetUrl = await ports.logs.publish(sha, summary)
    await commit(settle(await current(), sha, { ...outcome, targetUrl }, ports.clock.now()))
    ports.log(`${sha} ${outcome.verdict}: ${outcome.description}`)
  }

  async function finishPart(run: Running) {
    const result = await ports.boxes.collect(run.box, target(run))
    await commit(recordPart(await current(), run, result))
    await ports.boxes.idle(run.box)
    ports.log(`${label(run)} done on ${run.box}: ${result.failedSteps.length} failed of ${result.stepCount}`)
    await settleIfDone(run.sha)
  }

  async function checkRun(run: Running) {
    const progress = await ports.boxes.poll(run.box, target(run))
    if (progress.kind === "done") return finishPart(run)
    if (progress.kind === "lost") {
      await commit(requeue(await current(), run))
      ports.log(`${label(run)} lost its run on ${run.box}; queued again`)
      return
    }
    if (ports.clock.now() - run.startedAt <= config.runTimeoutMs) return
    for (const sibling of (await current()).running.filter((other) => other.sha === run.sha)) {
      await ports.boxes.stop(sibling.box, target(sibling))
      await ports.boxes.idle(sibling.box)
    }
    const minutes = Math.round(config.runTimeoutMs / 60_000)
    const outcome = {
      verdict: "error" as const,
      description: `part ${run.part} timed out after ${minutes} min`,
      targetUrl: null,
    }
    await commit(settle(await current(), run.sha, outcome, ports.clock.now()))
    ports.log(`${label(run)} timed out on ${run.box}`)
  }

  async function startQueued() {
    const before = await current()
    if (before.queue.length === 0) return
    const fleetRunning = await ports.fleet.runningBoxes()
    const busy = fleetRunning >= config.busyFleetRunning
    const cap = busy ? config.busyFleetBoxes : config.boxNames.length
    if (busy !== fleetBusy) {
      fleetBusy = busy
      ports.log(`fleet runs ${fleetRunning} boxes: capacity ${cap} box(es) (threshold ${config.busyFleetRunning})`)
    }
    const taken = new Set(before.running.map((run) => run.box))
    const free = config.boxNames.filter((box) => !taken.has(box)).slice(0, Math.max(0, cap - taken.size))
    const { state: next, starts } = assignBoxes(before, free, ports.clock.now())
    if (starts.length === 0) return
    await commit(next)
    for (const run of starts) {
      try {
        await ports.boxes.start(run.box, target(run))
        ports.log(`${label(run)} started on ${run.box}`)
      } catch (error) {
        await commit(requeue(await current(), run))
        ports.log(`${label(run)} could not start on ${run.box}: ${String(error)}`)
      }
    }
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
      for (const run of (await current()).running) {
        const stillRunning = (await current()).running.some((other) => other.sha === run.sha && other.part === run.part)
        if (stillRunning) await attempt(`checking ${label(run)}`, () => checkRun(run))
      }
      for (const sha of Object.keys((await current()).results))
        await attempt(`settling ${sha}`, () => settleIfDone(sha))
      await attempt("starting queued parts", startQueued)
      await attempt("posting statuses", reportStatuses)
    },
  }
}
