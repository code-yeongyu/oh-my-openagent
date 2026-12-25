import type { V1ToolDefinition } from "../kernel/host-types.ts"
import { defineFeature, type FeatureContext, type MicroFeature } from "../kernel/micro-feature.ts"

export type TaskStatus = "queued" | "running" | "completed" | "failed" | "cancelled"
export interface TaskRecord {
  id: string; title: string; status: TaskStatus; prompt: string
  sessionID?: string; parentSessionID?: string; result?: string; createdAt: number; updatedAt: number
  dependsOn: string[]; messages: string[]; steerDegraded: boolean
}
export interface CreateTaskInput { title: string; prompt: string; dependsOn?: string[]; id?: string; sessionID?: string; parentSessionID?: string }
export interface TaskOutput { id: string; status: TaskStatus; result: string | null; messages: string[]; steerDegraded: boolean }
export interface OrchestrationConfig { maxConcurrent: number }

/**
 * Injected session-runner port. When a runner is provided (via the
 * `session-runner` service, feature options, the ledger constructor, or
 * `createOrchestrationFeature(runner)`), promoted tasks really execute their
 * prompt through it. Without one, tasks honestly stay `queued`: nothing is
 * ever marked `running` without work actually in flight.
 *
 * A runner may be a bare function or an object exposing one of
 * `run` / `execute` / `runPrompt` / `prompt` / `start`. A HostClient-shaped
 * value (`{ session: { promptAsync | prompt } }`) is also accepted; it is
 * called with `{ path: { id: sessionID }, body: { parts: [...] } }` and
 * therefore requires the task to carry a `sessionID`.
 *
 * The resolved value may be a string (stored as the task result), an object
 * with `result` / `output` / `text` / `content` / `parts` (extracted as the
 * result), and/or `sessionID` / `sessionId` (stored on the task). An object
 * with a string `error` field, or a rejected promise, fails the task with
 * that message as its result.
 */
export interface SessionRunnerInput {
  taskId: string
  id: string
  title: string
  prompt: string
  text: string
  sessionID?: string
  parentSessionID?: string
  dependsOn: string[]
  signal?: AbortSignal
}
export type SessionRunnerFn = (input: SessionRunnerInput) => Promise<unknown>
export interface SessionRunnerPortObject {
  run?: SessionRunnerFn
  execute?: SessionRunnerFn
  runPrompt?: SessionRunnerFn
  prompt?: SessionRunnerFn
  start?: SessionRunnerFn
}
export type SessionRunnerPort = SessionRunnerFn | SessionRunnerPortObject

export interface TaskLedgerOptions {
  maxConcurrent?: unknown
  now?: () => number
  runner?: SessionRunnerPort
  resolveRunner?: () => SessionRunnerPort | undefined
  onChange?: () => void | Promise<void>
}

const STATUSES: TaskStatus[] = ["queued", "running", "completed", "failed", "cancelled"]
const TERMINAL: TaskStatus[] = ["completed", "failed", "cancelled"]
const STORAGE_KEY = "orchestration:tasks"

export function clampMaxConcurrent(value: unknown, fallback = 5): number {
  const n = typeof value === "number" ? value : typeof value === "string" ? Number(value) : Number.NaN
  if (!Number.isFinite(n)) return Math.min(16, Math.max(1, fallback))
  return Math.min(16, Math.max(1, Math.trunc(n)))
}
function isRecord(v: unknown): v is Record<string, unknown> { return typeof v === "object" && v !== null && !Array.isArray(v) }
function strField(args: Record<string, unknown>, key: string): string {
  const v = args[key]; return typeof v === "string" ? v : ""
}
function strProp(r: Record<string, unknown>, key: string): string | undefined {
  const v = r[key]; return typeof v === "string" && v ? v : undefined
}
function errMsg(e: unknown): string { return e instanceof Error ? e.message : String(e) }
function readMaxConcurrent(ctx: FeatureContext<OrchestrationConfig>): number {
  const cfg = ctx.config as unknown
  const fromCfg = isRecord(cfg) ? (cfg["maxConcurrent"] ?? cfg["max_concurrent"]) : undefined
  if (fromCfg !== undefined) return clampMaxConcurrent(fromCfg)
  const opt = ctx.options["maxConcurrent"] ?? ctx.options["max_concurrent"]
  if (opt !== undefined) return clampMaxConcurrent(opt)
  const nested = ctx.options["orchestration"]
  if (isRecord(nested)) return clampMaxConcurrent(nested["maxConcurrent"] ?? nested["max_concurrent"])
  return 5
}
function parseConfig(input: unknown): OrchestrationConfig {
  if (!isRecord(input)) return { maxConcurrent: 5 }
  return { maxConcurrent: clampMaxConcurrent(input["maxConcurrent"] ?? input["max_concurrent"]) }
}

export function normalizeSessionRunner(value: unknown): SessionRunnerFn | undefined {
  if (typeof value === "function") return value as SessionRunnerFn
  if (!isRecord(value)) return undefined
  for (const key of ["run", "execute", "runPrompt", "prompt", "start"] as const) {
    const fn = value[key]
    if (typeof fn === "function") return (input) => (fn as SessionRunnerFn).call(value, input)
  }
  const session = value["session"]
  if (isRecord(session)) {
    const raw = session["promptAsync"] ?? session["prompt"]
    if (typeof raw === "function") {
      const call = raw as (input: unknown) => Promise<unknown>
      return (input) => {
        if (!input.sessionID) throw new Error("session-runner: task has no sessionID to prompt")
        return call.call(session, { path: { id: input.sessionID }, body: { parts: [{ type: "text", text: input.prompt }] } })
      }
    }
  }
  return undefined
}

interface RunnerOutcome { result?: string; sessionID?: string; error?: string }
function textFromParts(parts: unknown): string | undefined {
  if (!Array.isArray(parts)) return undefined
  const texts: string[] = []
  for (const p of parts) {
    if (typeof p === "string") texts.push(p)
    else if (isRecord(p) && typeof p["text"] === "string") texts.push(p["text"])
  }
  return texts.length ? texts.join("") : undefined
}
function runnerOutcome(out: unknown): RunnerOutcome {
  if (typeof out === "string") return { result: out }
  if (!isRecord(out)) return {}
  const sessionID = strProp(out, "sessionID") ?? strProp(out, "sessionId")
  const base: RunnerOutcome = sessionID ? { sessionID } : {}
  const error = strProp(out, "error")
  if (error) return { ...base, error }
  for (const key of ["result", "output", "text", "content"] as const) {
    const v = strProp(out, key)
    if (v !== undefined) return { ...base, result: out[key] as string }
  }
  const fromParts = textFromParts(out["parts"])
  if (fromParts !== undefined) return { ...base, result: fromParts }
  const message = out["message"]
  if (isRecord(message)) {
    const nested = runnerOutcome(message)
    return { ...(nested.sessionID ? { sessionID: nested.sessionID } : base), ...(nested.result !== undefined ? { result: nested.result } : {}), ...(nested.error ? { error: nested.error } : {}) }
  }
  return base
}

// Task ledger with a real execution loop. Promotion is single-admission and
// probe-both: a queued task is promoted only when a concurrency slot is free
// AND every dependency has completed. Blocked tasks are skipped (no
// head-of-line block). Promotion runs the task prompt through the injected
// session runner when one is resolvable; with no runner, eligible tasks stay
// `queued` (honest state, never fake `running`). Settling a task promotes the
// next eligible task, so dependency chains execute in order.
export class TaskLedger {
  readonly maxConcurrent: number
  private readonly tasks = new Map<string, TaskRecord>()
  private readonly controllers = new Map<string, AbortController>()
  private readonly inFlight = new Map<string, Promise<void>>()
  private pendingNotify: Promise<void> | undefined
  private seq = 0
  private readonly now: () => number
  private readonly runner: SessionRunnerPort | undefined
  private readonly resolveRunner: (() => SessionRunnerPort | undefined) | undefined
  private readonly onChange: (() => void | Promise<void>) | undefined
  constructor(opts: number | TaskLedgerOptions = {}) {
    if (typeof opts === "number") { this.maxConcurrent = clampMaxConcurrent(opts); this.now = Date.now }
    else {
      this.maxConcurrent = clampMaxConcurrent(opts.maxConcurrent); this.now = opts.now ?? Date.now
      this.runner = opts.runner; this.resolveRunner = opts.resolveRunner; this.onChange = opts.onChange
    }
  }
  get size(): number { return this.tasks.size }
  get hasRunner(): boolean { return this.currentRunner() !== undefined }
  create(input: CreateTaskInput): TaskRecord {
    const title = input.title?.trim() ?? ""; const prompt = input.prompt?.trim() ?? ""
    if (!title) throw new Error("task_create requires a non-empty title")
    if (!prompt) throw new Error("task_create requires a non-empty prompt")
    let id = input.id?.trim() ?? ""
    if (!id) { do { id = `task-${++this.seq}` } while (this.tasks.has(id)) }
    if (this.tasks.has(id)) throw new Error(`task already exists: ${id}`)
    const t = this.now()
    const task: TaskRecord = {
      id, title, status: "queued", prompt, ...(input.sessionID ? { sessionID: input.sessionID } : {}), ...(input.parentSessionID ? { parentSessionID: input.parentSessionID } : {}),
      createdAt: t, updatedAt: t, dependsOn: [...(input.dependsOn ?? [])], messages: [], steerDegraded: false,
    }
    this.tasks.set(id, task); this.kick(); this.notify(); return this.clone(this.require(id))
  }
  get(id: string): TaskRecord | undefined {
    const t = this.tasks.get(id); return t ? this.clone(t) : undefined
  }
  list(): TaskRecord[] { return [...this.tasks.values()].map((t) => this.clone(t)) }
  update(id: string, patch: { status?: TaskStatus; result?: string; sessionID?: string }): TaskRecord {
    const task = this.require(id)
    if (patch.status !== undefined && !STATUSES.includes(patch.status)) throw new Error(`invalid task status: ${String(patch.status)}`)
    const wasRunning = task.status === "running"
    if (patch.status !== undefined) task.status = patch.status
    if (patch.result !== undefined) task.result = patch.result
    if (patch.sessionID !== undefined) task.sessionID = patch.sessionID
    task.updatedAt = this.now()
    if (patch.status !== undefined && TERMINAL.includes(patch.status)) {
      if (wasRunning) this.controllers.get(id)?.abort()
      this.kick()
    } else if (task.status === "running" && !this.inFlight.has(id)) {
      const runner = this.currentRunner()
      if (runner) this.startExecution(task, runner)
    }
    this.notify()
    return this.clone(task)
  }
  cancel(id: string): TaskRecord {
    const task = this.require(id)
    if (!TERMINAL.includes(task.status)) {
      this.controllers.get(id)?.abort()
      task.status = "cancelled"; task.updatedAt = this.now(); this.kick(); this.notify()
    }
    return this.clone(task)
  }
  // Follow-up semantics (PLAN D13): while a task is running its session is busy,
  // so the message cannot steer the live turn. It is appended for follow-up
  // delivery and steerDegraded flags that degraded steering.
  send(id: string, message: string): TaskRecord {
    const text = message?.trim() ?? ""
    if (!text) throw new Error("task_send requires a non-empty message")
    const task = this.require(id)
    task.messages.push(text)
    if (task.status === "running") task.steerDegraded = true
    task.updatedAt = this.now(); this.notify(); return this.clone(task)
  }
  output(id: string): TaskOutput {
    const t = this.require(id)
    return { id: t.id, status: t.status, result: t.result ?? null, messages: [...t.messages], steerDegraded: t.steerDegraded }
  }
  promote(): TaskRecord[] { return this.kick() }
  /**
   * Start every currently eligible task (slot free, dependencies completed)
   * through the session runner, then wait until no execution is in flight
   * and the last change notification (persistence) has flushed. Execution is
   * cascading: a task that completes may promote its dependents.
   */
  async drain(): Promise<void> {
    this.kick()
    await this.whenIdle()
  }
  /** Wait until no runner execution is in flight and persistence has flushed. */
  async whenIdle(): Promise<void> {
    for (;;) {
      if (this.inFlight.size) { await Promise.allSettled([...this.inFlight.values()]); continue }
      const pending = this.pendingNotify
      if (pending) { this.pendingNotify = undefined; await pending; continue }
      break
    }
  }
  snapshot(): TaskRecord[] { return this.list() }
  restore(tasks: unknown): void {
    if (!Array.isArray(tasks)) return
    let loaded = false
    for (const raw of tasks) {
      if (!isRecord(raw) || typeof raw["id"] !== "string" || typeof raw["title"] !== "string") continue
      const parsed = STATUSES.includes(raw["status"] as TaskStatus) ? (raw["status"] as TaskStatus) : "queued"
      // A persisted `running` task was interrupted mid-flight: it never
      // finished, so it honestly re-enters as `queued` (and re-executes
      // through the runner below when one is available) instead of
      // resurrecting as fake-running.
      const status: TaskStatus = parsed === "running" ? "queued" : parsed
      const t: TaskRecord = {
        id: raw["id"], title: raw["title"], status,
        prompt: typeof raw["prompt"] === "string" ? raw["prompt"] : "",
        ...(typeof raw["sessionID"] === "string" ? { sessionID: raw["sessionID"] } : {}),
        ...(typeof raw["parentSessionID"] === "string" ? { parentSessionID: raw["parentSessionID"] } : {}),
        ...(typeof raw["result"] === "string" ? { result: raw["result"] } : {}),
        createdAt: typeof raw["createdAt"] === "number" ? raw["createdAt"] : this.now(),
        updatedAt: typeof raw["updatedAt"] === "number" ? raw["updatedAt"] : this.now(),
        dependsOn: Array.isArray(raw["dependsOn"]) ? raw["dependsOn"].filter((d): d is string => typeof d === "string") : [],
        messages: Array.isArray(raw["messages"]) ? raw["messages"].filter((m): m is string => typeof m === "string") : [],
        steerDegraded: raw["steerDegraded"] === true,
      }
      this.tasks.set(t.id, t)
      loaded = true
      const n = /^task-(\d+)$/.exec(t.id); if (n) this.seq = Math.max(this.seq, Number(n[1]))
    }
    if (loaded) { this.kick(); this.notify() }
  }
  private currentRunner(): SessionRunnerFn | undefined {
    try {
      if (this.resolveRunner) return normalizeSessionRunner(this.resolveRunner())
    } catch { return undefined }
    return normalizeSessionRunner(this.runner)
  }
  private kick(): TaskRecord[] {
    const runner = this.currentRunner()
    if (!runner) return []
    const promoted: TaskRecord[] = []
    for (;;) {
      const runningCount = [...this.tasks.values()].filter((t) => t.status === "running").length
      if (runningCount >= this.maxConcurrent) break
      const next = [...this.tasks.values()].find((t) => t.status === "queued" && !this.inFlight.has(t.id) && this.depsCompleted(t))
      if (!next) break
      next.status = "running"; next.updatedAt = this.now()
      promoted.push(this.clone(next))
      this.startExecution(next, runner)
    }
    if (promoted.length) this.notify()
    return promoted
  }
  private startExecution(task: TaskRecord, runner: SessionRunnerFn): void {
    if (this.inFlight.has(task.id)) return
    const controller = new AbortController()
    this.controllers.set(task.id, controller)
    const input: SessionRunnerInput = {
      taskId: task.id, id: task.id, title: task.title, prompt: task.prompt, text: task.prompt,
      dependsOn: [...task.dependsOn], signal: controller.signal,
      ...(task.sessionID ? { sessionID: task.sessionID } : {}),
      ...(task.parentSessionID ? { parentSessionID: task.parentSessionID } : {}),
    }
    const run = async (): Promise<void> => {
      try {
        const outcome = runnerOutcome(await runner(input))
        if (outcome.error) throw new Error(outcome.error)
        const cur = this.tasks.get(task.id)
        if (cur && cur.status === "running") {
          cur.status = "completed"
          if (outcome.result !== undefined) cur.result = outcome.result
          if (outcome.sessionID) cur.sessionID = outcome.sessionID
          cur.updatedAt = this.now()
        }
      } catch (e) {
        const cur = this.tasks.get(task.id)
        if (cur && cur.status === "running" && !controller.signal.aborted) {
          cur.status = "failed"; cur.result = errMsg(e); cur.updatedAt = this.now()
        }
      } finally {
        this.controllers.delete(task.id)
        this.inFlight.delete(task.id)
        this.notify()
        this.kick()
      }
    }
    this.inFlight.set(task.id, run())
  }
  private notify(): void {
    if (!this.onChange) return
    try { this.pendingNotify = Promise.resolve(this.onChange()).catch(() => {}) }
    catch { this.pendingNotify = Promise.resolve() }
  }
  private require(id: string): TaskRecord {
    const t = this.tasks.get(id); if (!t) throw new Error(`task not found: ${id}`); return t
  }
  private depsCompleted(task: TaskRecord): boolean {
    return task.dependsOn.every((dep) => this.tasks.get(dep)?.status === "completed")
  }
  private clone(t: TaskRecord): TaskRecord {
    return { ...t, dependsOn: [...t.dependsOn], messages: [...t.messages] }
  }
}

export function createOrchestrationFeature(defaultRunner?: SessionRunnerPort): MicroFeature<OrchestrationConfig> {
  return defineFeature<OrchestrationConfig>({
    name: "orchestration", apiVersion: 1, provides: ["task-ledger"],
    claims: { tools: ["task_create", "task_list", "task_get", "task_update", "task_cancel", "task_send", "task_output"] },
    configSchema: { parse: parseConfig },
    async init(ctx) {
      let persist: () => Promise<void> = async () => {}
      const ledger = new TaskLedger({
        maxConcurrent: readMaxConcurrent(ctx),
        onChange: () => persist(),
        resolveRunner: () => {
          const fromServices = ctx.services.get("session-runner")
          if (fromServices !== undefined) return fromServices as SessionRunnerPort
          const fromOptions = ctx.options["sessionRunner"] ?? ctx.options["session-runner"]
          if (fromOptions !== undefined) return fromOptions as SessionRunnerPort
          return defaultRunner
        },
      })
      persist = async (): Promise<void> => { await ctx.storage.set(STORAGE_KEY, ledger.snapshot()) }
      try { ledger.restore(await ctx.storage.get(STORAGE_KEY)) } catch { ctx.log("[orchestration] storage load failed; starting empty") }
      ctx.services.set("task-ledger", ledger)
      const run = async (fn: () => unknown): Promise<unknown> => {
        try { const out = fn(); await persist(); return out } catch (e) { return { error: errMsg(e) } }
      }
      const obj = { type: "object", properties: {} } as Record<string, unknown>
      const tools: Record<string, V1ToolDefinition> = {
        task_create: {
          description: "Create a task in the ledger. When a session-runner service is available the prompt really executes through it once a slot is free (maxConcurrent) and all dependsOn tasks completed; the task then ends completed (with the runner result) or failed. Without a session runner the task stays queued (never fake-running) until a terminal status is set manually or a runner appears.",
          args: { ...obj, properties: { title: { type: "string" }, prompt: { type: "string" }, sessionID: { type: "string" }, dependsOn: { type: "array", items: { type: "string" } } }, required: ["title", "prompt"] },
          execute: async (args, toolCtx) => run(() => {
            // Lineage (distinct from sessionID, which names an existing
            // target session): the calling session becomes the task's
            // parent so a runner-created child can link via parentID.
            const parentSessionID = toolCtx && typeof toolCtx.sessionID === "string" && toolCtx.sessionID.length > 0 ? toolCtx.sessionID : undefined
            const sessionID = strField(args, "sessionID")
            return ledger.create({
              title: strField(args, "title"), prompt: strField(args, "prompt"),
              ...(sessionID ? { sessionID } : {}),
              ...(parentSessionID ? { parentSessionID } : {}),
              dependsOn: Array.isArray(args["dependsOn"]) ? args["dependsOn"].filter((d): d is string => typeof d === "string") : undefined,
            })
          }),
        },
        task_list: { description: "List all tasks in the ledger.", args: obj, execute: async () => run(() => ({ tasks: ledger.list() })) },
        task_get: {
          description: "Get one task by id.", args: { ...obj, properties: { id: { type: "string" } }, required: ["id"] },
          execute: async (args) => run(() => ledger.get(strField(args, "id")) ?? { error: `task not found: ${strField(args, "id")}` }),
        },
        task_update: {
          description: "Update a task status (queued|running|completed|failed|cancelled), result, or sessionID. Completing a task may promote queued dependents, executing them through the session runner when one is available.",
          args: { ...obj, properties: { id: { type: "string" }, status: { type: "string" }, result: { type: "string" }, sessionID: { type: "string" } }, required: ["id"] },
          execute: async (args) => run(() => ledger.update(strField(args, "id"), {
            status: typeof args["status"] === "string" ? (args["status"] as TaskStatus) : undefined,
            result: typeof args["result"] === "string" ? args["result"] : undefined,
            sessionID: typeof args["sessionID"] === "string" && args["sessionID"] ? args["sessionID"] : undefined,
          })),
        },
        task_cancel: {
          description: "Cancel a queued or running task (aborts its runner signal); frees its slot for the next eligible queued task.", args: { ...obj, properties: { id: { type: "string" } }, required: ["id"] },
          execute: async (args) => run(() => ledger.cancel(strField(args, "id"))),
        },
        task_send: {
          description: "Send a message to a task. FollowUp semantics: when the task session is busy (status running) the message cannot steer the live turn; it is appended to task.messages for follow-up delivery after the current turn and steerDegraded is set to true (degraded steering, PLAN D13).",
          args: { ...obj, properties: { id: { type: "string" }, message: { type: "string" } }, required: ["id", "message"] },
          execute: async (args) => run(() => ledger.send(strField(args, "id"), strField(args, "message"))),
        },
        task_output: {
          description: "Get a task's output: id, status, result, queued follow-up messages, and steerDegraded flag.", args: { ...obj, properties: { id: { type: "string" } }, required: ["id"] },
          execute: async (args) => run(() => ledger.output(strField(args, "id"))),
        },
      }
      return { tools }
    },
  })
}
export const orchestration = createOrchestrationFeature()
