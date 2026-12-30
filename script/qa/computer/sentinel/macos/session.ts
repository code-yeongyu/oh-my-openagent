import {
  type ConsoleFacts,
  type ConsoleLoss,
  ConsoleLostError,
  isConsoleFacts,
  OffConsoleError,
  offConsoleCause,
} from "../console.ts"
import type { DesktopSnapshot } from "../observation.ts"
import { isFailedFinalRead, LANDING_MS, parseEvents, type SentinelEvent } from "../summary.ts"
import { Act } from "./act.ts"
import { type ControlLine, Helper } from "./helper.ts"

// A recording session on a macOS QA desktop: the typist (the synthetic user), the recorder watching it, and for the
// self-test the planter plus an idle app to activate. `segment` cuts one judged trial out of the continuous recording.

export type HelperPaths = {
  readonly recorder: string
  readonly planter: string
  readonly typist: string
  readonly typistApp: string
  readonly idle: string
  readonly idleApp: string
}

type SessionOptions = {
  readonly helpers: HelperPaths
  readonly targetPids: readonly number[]
  readonly withPlanter: boolean
  /** May answer how to take its change of the desktop back; that is done when the session then fails to open. */
  readonly beforeTypist?: (session: MacSession) => Promise<WayBack | undefined>
}

export type WayBack = () => Promise<void>

/** Whether the synthetic user types through a segment. A foreground lease ends at the user's first key. */
type User = "typing" | "idle"

type MacSnapshot = DesktopSnapshot & { readonly displayVisible: boolean }

const HELLO_MS = 15_000
const MARKER_MS = 3_000
// The recorder's stop waits up to RECORDER_DRAIN_MS for new-window reads and window-observer registrations still
// running, and its final field read retries for up to RECORDER_FINAL_MS. Both budgets are sent with the command, and
// the harness waits for each marker at least that long plus its own marker allowance, so a slow drain ends in the
// stop marker's pendingReads and pendingRegistrations facts, never in the harness's own timeout.
const RECORDER_DRAIN_MS = 4_000
const RECORDER_FINAL_MS = 1_000
const KEYSTROKE_MS = 2_500

const numberField = (line: ControlLine, field: string): number => {
  const value = line[field]
  if (typeof value !== "number") throw new Error(`${line.ctl} line has no numeric ${field}: ${JSON.stringify(line)}`)
  return value
}

export function receiptsOf(error: unknown): string[] {
  return error instanceof Error && "receipts" in error && Array.isArray(error.receipts)
    ? error.receipts.map(String)
    : []
}

export class MacSession {
  readonly events: SentinelEvent[] = []
  private readonly protocolFaults: string[] = []
  private readonly eventWaiters = new Set<(event: SentinelEvent) => void>()
  private readonly helpers: Helper[] = []
  private readonly acts: Act[] = []
  private readonly consoleLoss = Promise.withResolvers<never>()
  private lost: ConsoleLostError | undefined
  private wayBack: WayBack | undefined
  recorder: Helper | undefined
  typist: Helper | undefined
  planter: Helper | undefined
  idle: Helper | undefined
  typistPid = 0
  typistWindow = 0
  idlePid = 0

  private constructor(private readonly typistPath: string) {
    // A loss may be reported while nothing is waiting; the next wait still rejects with it.
    this.consoleLoss.promise.catch(() => undefined)
  }

  private untilConsoleLost<T>(work: Promise<T>): Promise<T> {
    return Promise.race([this.consoleLoss.promise, work])
  }

  /** The first loss ends the session: a helper that still could post is sent no further command. */
  private lose(loss: ConsoleLoss): ConsoleLostError {
    this.lost ??= new ConsoleLostError(loss)
    for (const helper of this.helpers) helper.refuse(this.lost)
    for (const act of this.acts) act.kill()
    this.consoleLoss.reject(this.lost)
    return this.lost
  }

  private record = (line: string): void => {
    const parsed = parseEvents(line)
    this.protocolFaults.push(...parsed.faults)
    for (const event of parsed.events) {
      this.events.push(event)
      if (event.kind === "console_lost") this.lose(event)
      for (const waiter of [...this.eventWaiters]) waiter(event)
    }
  }

  private async start(role: string, command: readonly string[], ready = "hello"): Promise<[Helper, ControlLine]> {
    if (this.lost !== undefined) throw this.lost
    const helper = Helper.spawn(role, command, this.record)
    const hello = helper.next((line) => line.ctl === ready, HELLO_MS, `its ${ready} line`)
    this.helpers.push(helper)
    return [helper, await hello]
  }

  static async open(options: SessionOptions): Promise<MacSession> {
    const session = new MacSession(options.helpers.typist)
    try {
      await session.untilConsoleLost(session.launch(options))
      return session
    } catch (error) {
      await session.wayBack?.().catch((stuck: unknown) => stuck !== error && console.error(stuck))
      throw await session.closeAfter(error)
    }
  }

  private async launch(options: SessionOptions): Promise<void> {
    const cause = offConsoleCause(await this.consoleFacts())
    if (cause !== undefined) throw new OffConsoleError(cause)
    if (options.withPlanter) {
      const [planter] = await this.start("planter", [options.helpers.planter])
      this.planter = planter
      const [idle, idleHello] = await this.start("idle", [options.helpers.idle, "--idle"])
      this.idle = idle
      this.idlePid = numberField(idleHello, "pid")
    }
    this.wayBack = await options.beforeTypist?.(this)
    const [typist, hello] = await this.start("typist", [options.helpers.typist])
    if (hello.frontmost !== true) throw new Error("typist could not become the frontmost app; no synthetic user")
    this.typist = typist
    this.typistPid = numberField(hello, "pid")
    this.typistWindow = numberField(hello, "window")
    const args = ["--user-pid", String(this.typistPid), "--target-pid", options.targetPids.join(",")]
    const [recorder] = await this.start("recorder", [options.helpers.recorder, ...args], "ready")
    this.recorder = recorder
  }

  private async consoleFacts(): Promise<ConsoleFacts | undefined> {
    const [, line] = await this.start("console check", [this.typistPath, "--console"], "console")
    return isConsoleFacts(line.console) ? line.console : undefined
  }

  /** Runs a command and answers its exit code. A lost console kills it, and closing the session waits for its end. */
  async run(command: readonly string[], env: Readonly<Record<string, string>>): Promise<number> {
    if (this.lost !== undefined) throw this.lost
    const act = new Act(command, env)
    this.acts.push(act)
    return this.untilConsoleLost(act.ended)
  }

  /** Asked right before a process other than a helper posts `input`. A miss ends the session like a helper's own. */
  async holdConsole(input: string): Promise<void> {
    const facts = await this.consoleFacts()
    if (offConsoleCause(facts) === undefined) return
    const unread = { readable: false, onConsole: false, loginDone: false, screenLocked: false }
    throw this.lose({ input, console: facts ?? unread, mayBeDown: [] })
  }

  nextEvent(match: (event: SentinelEvent) => boolean, timeoutMs: number, what: string): Promise<SentinelEvent> {
    const awaited = new Promise<SentinelEvent>((resolve, reject) => {
      const timer = setTimeout(() => {
        this.eventWaiters.delete(waiter)
        reject(new Error(`waited ${timeoutMs} ms for ${what}, never came`))
      }, timeoutMs)
      const waiter = (event: SentinelEvent): void => {
        if (!match(event)) return
        clearTimeout(timer)
        this.eventWaiters.delete(waiter)
        resolve(event)
      }
      this.eventWaiters.add(waiter)
    })
    // As in Helper.next: a run that ended first leaves this wait unawaited.
    awaited.catch(() => undefined)
    return awaited
  }

  private need(helper: Helper | undefined, role: string): Helper {
    if (helper === undefined) throw new Error(`session has no ${role}`)
    return helper
  }

  /** Rejects as soon as a helper reports that the console was lost, whatever the segment is waiting for. */
  segment(act: () => Promise<void>, windowMs: number, user: User = "typing"): Promise<SentinelEvent[]> {
    return this.untilConsoleLost(this.recordSegment(act, windowMs, user))
  }

  private async recordSegment(act: () => Promise<void>, windowMs: number, user: User): Promise<SentinelEvent[]> {
    const recorder = this.need(this.recorder, "recorder")
    const typist = this.need(this.typist, "typist")
    const reset = typist.next((line) => line.ctl === "reset", MARKER_MS, "typist reset")
    typist.send("reset")
    await reset
    if (user === "typing") {
      const firstKey = this.nextEvent(
        (event) => event.kind === "typed" && event.index === 0,
        KEYSTROKE_MS,
        "first keystroke",
      )
      typist.send("type")
      await firstKey
    }
    await Bun.sleep(LANDING_MS)

    const started = this.nextEvent((event) => event.kind === "start", MARKER_MS, "recorder start marker")
    recorder.send("start")
    const start = await started
    if (this.lost !== undefined) throw this.lost
    await act()
    await Bun.sleep(windowMs)

    if (user === "typing")
      await this.nextEvent((event) => event.kind === "typed", KEYSTROKE_MS, "a keystroke after the window")
    await Bun.sleep(LANDING_MS)
    const stopWait = RECORDER_DRAIN_MS + MARKER_MS
    const stopped = this.nextEvent((event) => event.kind === "stop", stopWait, "recorder stop marker")
    const finalWait = RECORDER_DRAIN_MS + RECORDER_FINAL_MS + MARKER_MS
    const finalRead = this.nextEvent(
      (event) => (event.kind === "field" && event.final) || isFailedFinalRead(event),
      finalWait,
      "final field read",
    )
    recorder.send(`stop ${RECORDER_DRAIN_MS}`)
    recorder.send(`final ${RECORDER_FINAL_MS}`)
    const [stop, final] = await Promise.all([stopped, finalRead])

    if (this.protocolFaults.length > 0) throw new Error(`helper protocol broken: ${this.protocolFaults.join("; ")}`)
    const ours = new Set<SentinelEvent>([start, stop, final])
    return this.events.filter((event) => {
      if (event.t > final.t) return false
      // Keys of an earlier segment went with the reset; an idle user types none that would say so.
      if (user === "idle" && event.kind === "typed") return false
      if (event.kind === "start" || event.kind === "stop") return ours.has(event)
      if (event.kind === "field" && event.final) return ours.has(event)
      return true
    })
  }

  async snapshot(): Promise<MacSnapshot> {
    const recorder = this.need(this.recorder, "recorder")
    const reply = recorder.next((line) => line.ctl === "snapshot", MARKER_MS, "desktop snapshot")
    recorder.send("snapshot")
    const line = await reply
    const pointer = line.pointer
    const order = line.order
    if (typeof pointer !== "object" || pointer === null || !("x" in pointer) || !("y" in pointer))
      throw new Error(`snapshot has no pointer: ${JSON.stringify(line)}`)
    if (!Array.isArray(order) || typeof line.focused !== "string")
      throw new Error(`malformed snapshot: ${JSON.stringify(line)}`)
    return {
      frontmostPid: numberField(line, "frontmostPid"),
      focused: line.focused,
      order: order.map(String),
      pointer: { x: Number(pointer.x), y: Number(pointer.y) },
      displayVisible: line.displayVisible === true,
    }
  }

  private async stopHelpers(): Promise<{ failures: string[]; procs: string }> {
    for (const act of this.acts) act.kill()
    await Promise.allSettled(this.acts.map((act) => act.ended))
    const failures: string[] = []
    const stop = async (helper: Helper): Promise<void> => {
      try {
        await helper.stop()
      } catch (error) {
        failures.push(`${helper.role}: ${error instanceof Error ? error.message : String(error)}`)
      }
    }
    await Promise.all(this.helpers.map(stop))
    const alive = this.helpers.filter((helper) => helper.alive()).map((helper) => helper.role)
    return { failures, procs: `procs ${alive.length}${alive.length === 0 ? "" : ` (${alive.join(",")})`}` }
  }

  async close(): Promise<string[]> {
    const { failures, procs } = await this.stopHelpers()
    if (failures.length > 0) throw new Error(`cleanup failed: ${failures.join("; ")}`)
    return [procs]
  }

  /** Closes a run that `cause` already ended and returns that cause; a cleanup that fails only adds to its receipts. */
  async closeAfter(cause: unknown): Promise<Error & { receipts: string[] }> {
    const { failures, procs } = await this.stopHelpers()
    const receipts = [...failures.map((failure) => `cleanup FAILED: ${failure}`), procs]
    return Object.assign(cause instanceof Error ? cause : new Error(String(cause)), { receipts })
  }
}
