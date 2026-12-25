// Hermes-parity reimplementation (Nous Research Hermes Agent, MIT).
// Source behavior: `hermes-agent` tools/delegate_task_tool.py +
// tools/delegate_tool_tasks.py (tool surface, batch validation, images cap),
// agent/subagents/config.py (max_concurrent_children default 10 floor 1 no
// ceiling, max_spawn_depth default 1, orchestrator_enabled),
// agent/subagents/toolsets.py (child toolsets: blocked always, leaf strips
// delegation+kanban, orchestrators re-granted delegation),
// agent/subagents/spawn.py + child_run.py (isolated child, goal+context as
// first turn, result shape), agent/subagents/output_schema.py (validate,
// raw text kept, one bounded correction retry), agent/subagents/registry.py
// (list/steer/stop control plane), agent/subagents/background.py + resumable.py
// (durable background units, continue), agent/subagents/live_log.py
// (pre-created live transcripts), plugins/delegation/default (default
// provider). W7 rows H455-H468 (S4-D01..D14). G02-G05 contracts come from
// hermes-dispatch.ts. This module never creates host sessions itself:
// children run through the injected `runDelegateChild` dep, absent which
// every spawn refuses by exact name.

import { createHash, randomBytes } from "node:crypto"
import { appendFileSync, mkdirSync } from "node:fs"
import { join } from "node:path"
import { defineFeature, type FeatureContext, type MicroFeature } from "../kernel/micro-feature.ts"
import {
  delegateTaskArgsError,
  HermesDelegationBackends,
  normalizeDelegateTaskArgs,
  planDelegateDelivery,
  validateDelegateOutput,
} from "./hermes-dispatch.ts"
import { atomicWriteHermesCronJson } from "./hermes-cron-store.ts"

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value)
}
function errText(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}
export function digestHermesDelegation(text: string): string {
  return createHash("sha256").update(text, "utf8").digest("hex")
}

// ---------------------------------------------------------------------------
// Configuration facts (S4-D02, D11, D14)
// ---------------------------------------------------------------------------

export const HERMES_DELEGATION_DEFAULT_MAX_CONCURRENT = 10
export const HERMES_DELEGATION_DEFAULT_MAX_SPAWN_DEPTH = 1
export const HERMES_DELEGATION_MAX_IMAGES_PER_TASK = 8
export const HERMES_DELEGATION_CHILD_TIMEOUT_FLOOR_SECONDS = 30

export interface HermesDelegationConfig {
  maxConcurrentChildren: number
  maxSpawnDepth: number
  orchestratorEnabled: boolean
  independentCompletions: boolean
  configuredBackend: string
  childTimeoutSeconds: number | null
  oneshotMaxChildren: number
}

export function resolveHermesDelegationConfig(partial: Partial<HermesDelegationConfig> = {}): HermesDelegationConfig & { warnings: string[] } {
  const warnings: string[] = []
  let maxConcurrent = partial.maxConcurrentChildren ?? HERMES_DELEGATION_DEFAULT_MAX_CONCURRENT
  if (!Number.isFinite(maxConcurrent) || maxConcurrent < 1) maxConcurrent = 1
  maxConcurrent = Math.floor(maxConcurrent)
  if (maxConcurrent > HERMES_DELEGATION_DEFAULT_MAX_CONCURRENT) {
    warnings.push(`delegation.max_concurrent_children=${maxConcurrent} exceeds the default 10; child cost grows linearly with concurrency`)
  }
  let maxSpawnDepth = partial.maxSpawnDepth ?? HERMES_DELEGATION_DEFAULT_MAX_SPAWN_DEPTH
  if (!Number.isFinite(maxSpawnDepth) || maxSpawnDepth < 1) maxSpawnDepth = 1
  maxSpawnDepth = Math.floor(maxSpawnDepth)
  let childTimeout = partial.childTimeoutSeconds ?? null
  if (childTimeout !== null && childTimeout > 0 && childTimeout < HERMES_DELEGATION_CHILD_TIMEOUT_FLOOR_SECONDS) {
    childTimeout = HERMES_DELEGATION_CHILD_TIMEOUT_FLOOR_SECONDS
  }
  return {
    maxConcurrentChildren: maxConcurrent,
    maxSpawnDepth,
    orchestratorEnabled: partial.orchestratorEnabled ?? true,
    independentCompletions: partial.independentCompletions ?? false,
    configuredBackend: partial.configuredBackend ?? "default",
    childTimeoutSeconds: childTimeout,
    oneshotMaxChildren: partial.oneshotMaxChildren ?? 2,
    warnings,
  }
}

/** Depth-derived role (D11): capability is computed, never model-named. */
export function hermesDelegationChildRole(input: {
  parentDepth: number
  maxSpawnDepth: number
  orchestratorEnabled: boolean
  routeToolsets?: readonly string[]
}): "leaf" | "orchestrator" {
  const childDepth = input.parentDepth + 1
  if (input.routeToolsets !== undefined && !input.routeToolsets.includes("delegation")) return "leaf"
  if (!input.orchestratorEnabled) return "leaf"
  if (input.maxSpawnDepth < 2) return "leaf"
  return childDepth < input.maxSpawnDepth ? "orchestrator" : "leaf"
}

export const HERMES_DELEGATION_BLOCKED_TOOLS = ["delegate_task", "clarify", "memory", "send_message", "cronjob_manage", "desktop_project"] as const

/**
 * Child toolsets (D04): parent surface narrowed, never widened. Leaf
 * children lose the whole delegation and kanban toolsets; orchestrators
 * get `delegation` re-added unconditionally.
 */
export function resolveHermesChildToolsets(input: {
  parentToolsets: readonly string[]
  role: "leaf" | "orchestrator"
  routeToolsets?: readonly string[]
  inheritMcpToolsets?: boolean
  parentMcpToolsets?: readonly string[]
}): { toolsets: string[]; deniedTools: string[] } {
  const base = input.routeToolsets !== undefined
    ? input.parentToolsets.filter((t) => input.routeToolsets!.includes(t))
    : [...input.parentToolsets]
  const toolsets = new Set(base)
  for (const blocked of HERMES_DELEGATION_BLOCKED_TOOLS) {
    if (!(input.role === "orchestrator" && blocked === "delegate_task")) toolsets.delete(blocked)
  }
  if (input.role === "leaf") {
    toolsets.delete("delegation")
    toolsets.delete("kanban")
  }
  if (input.role === "orchestrator") toolsets.add("delegation")
  if ((input.inheritMcpToolsets ?? true) && input.parentMcpToolsets !== undefined) {
    for (const mcp of input.parentMcpToolsets) toolsets.add(mcp)
  }
  const deniedTools = [...HERMES_DELEGATION_BLOCKED_TOOLS, "delegation", "kanban"].filter((t, i, arr) => arr.indexOf(t) === i && !toolsets.has(t))
  return { toolsets: [...toolsets], deniedTools }
}

// ---------------------------------------------------------------------------
// Child runner dep + records (D01, D03, D08, D10, D13)
// ---------------------------------------------------------------------------

export interface HermesDelegateChildInput {
  goal: string
  context: string
  outputSchema: Record<string, unknown> | null
  images: string[]
  group: string | null
  role: "leaf" | "orchestrator"
  depth: number
  toolsets: string[]
  subagentId: string
  delegationId: string
  parentSessionId: string
  taskIndex: number
  signal: AbortSignal
  isCancelled: () => boolean
  steerMessages: string[]
  childTimeoutSeconds: number | null
}
export interface HermesDelegateChildResult {
  status?: "completed" | "failed" | "error" | "timeout" | "interrupted"
  summary?: string
  output?: string
  error?: string
  exitReason?: "completed" | "max_iterations" | "interrupted" | "error" | "timeout"
  toolTrace?: unknown[]
  tokens?: number
  costUsd?: number
  truncated?: boolean
}
export type HermesDelegateChildRunner = (input: HermesDelegateChildInput) => Promise<HermesDelegateChildResult>

export interface HermesDelegateStateDb {
  recordDelegation: (delegation: {
    delegationId: string
    originSession: string
    originUiSessionId?: string
    parentSessionId?: string | null
    state: string
    dispatchedAt?: number
    completedAt?: number | null
    eventJson?: string | null
    resultJson?: string | null
    deliveryState?: string
    taskJson?: string | null
    originSessionId?: string
  }) => void
  pinResumableSubagent?: (record: {
    subagentId: string
    state: string
    pinned?: boolean
    stopCause?: string | null
    recordJson: string
    expiresAt?: number | null
  }) => void
}

export const HERMES_DELEGATION_RUNNER_DEP = "runDelegateChild" as const

export type HermesDelegationChildStatus = "queued" | "running" | "completed" | "failed" | "interrupted" | "timeout" | "error" | "cancelled"

export interface HermesDelegationChildRecord {
  subagent_id: string
  delegation_id: string
  task_index: number
  goal: string
  context: string
  group: string | null
  role: "leaf" | "orchestrator"
  depth: number
  status: HermesDelegationChildStatus
  parent_session_id: string
  parent_subagent_id: string | null
  live_log_path: string
  summary: string | null
  error: string | null
  exit_reason: string | null
  schema_valid: boolean | null
  schema_errors: string[]
  tool_trace: unknown[]
  tokens: number | null
  cost_usd: number | null
  truncated: boolean
  steer_messages: string[]
  missed_steer: string[]
  created_at_ms: number
  updated_at_ms: number
}

export interface HermesDelegationDeps {
  runDelegateChild?: HermesDelegateChildRunner
  stateDb?: HermesDelegateStateDb
  profileHome?: string
  dataDir?: string
  config?: Partial<HermesDelegationConfig>
  /** G05 backend registry; absent installs the always-available default provider (D06). */
  backends?: HermesDelegationBackends
  nowMs?: () => number
  idGen?: () => string
  parentToolsets?: readonly string[]
  parentMcpToolsets?: readonly string[]
  inheritMcpToolsets?: boolean
  sessionKind?: string
}

interface ActiveChild {
  record: HermesDelegationChildRecord
  controller: AbortController
  promise: Promise<HermesDelegationChildRecord> | null
  task: Record<string, unknown>
  routeToolsets?: readonly string[]
}

const PLACEHOLDER_GOALS = new Set(["test", "todo", "tbd", "do it", "task", "example", "placeholder"])

export class HermesDelegationService {
  readonly config: ReturnType<typeof resolveHermesDelegationConfig>
  private readonly deps: HermesDelegationDeps
  private readonly children = new Map<string, ActiveChild>()
  private readonly backendsRegistry: HermesDelegationBackends
  private activeCount = 0
  private warnedOverDefault = false

  constructor(deps: HermesDelegationDeps = {}) {
    this.deps = deps
    this.config = resolveHermesDelegationConfig(deps.config)
    // Over-default concurrency warnings surface once, on the first spawn result.
    this.backendsRegistry = deps.backends ?? new HermesDelegationBackends()
    if (deps.backends === undefined) {
      this.backendsRegistry.register({ name: "default", available: () => true })
    }
  }

  private nowMs(): number {
    return (this.deps.nowMs ?? (() => Date.now()))()
  }
  private newId(prefix: string): string {
    return `${prefix}_${(this.deps.idGen ?? (() => randomBytes(6).toString("hex")))()}`
  }
  private home(): string {
    return this.deps.profileHome ?? join(this.deps.dataDir ?? "", "hermes")
  }
  private liveLogPath(delegationId: string, taskIndex: number): string {
    return join(this.home(), "cache", "delegation", "live", delegationId, `task-${taskIndex}.log`)
  }
  private appendLiveLog(record: HermesDelegationChildRecord, line: string): void {
    try {
      mkdirSync(join(this.home(), "cache", "delegation", "live", record.delegation_id), { recursive: true, mode: 0o700 })
      appendFileSync(record.live_log_path, `${line}\n`, { encoding: "utf8", mode: 0o600 })
    } catch (error) {
      void errText(error)
    }
  }

  private recordLedger(record: HermesDelegationChildRecord, state: string): void {
    if (this.deps.stateDb === undefined) return
    try {
      this.deps.stateDb.recordDelegation({
        delegationId: record.delegation_id,
        originSession: record.parent_session_id,
        parentSessionId: record.parent_subagent_id,
        state,
        dispatchedAt: Math.floor(record.created_at_ms / 1000),
        completedAt: record.status === "completed" || record.status === "failed" || record.status === "error" ? Math.floor(record.updated_at_ms / 1000) : null,
        eventJson: JSON.stringify({ subagent_id: record.subagent_id, status: record.status }),
        resultJson: record.summary !== null ? JSON.stringify({ summary: record.summary }) : null,
        deliveryState: state === "completed" ? "delivered" : "pending",
        taskJson: JSON.stringify({ goal: record.goal, depth: record.depth, role: record.role }),
        originSessionId: record.parent_session_id,
      })
    } catch (error) {
      void errText(error)
    }
  }

  private pinResumable(record: HermesDelegationChildRecord, stoppedByPerson: boolean): void {
    if (this.deps.stateDb?.pinResumableSubagent === undefined) return
    try {
      this.deps.stateDb.pinResumableSubagent({
        subagentId: record.subagent_id,
        state: stoppedByPerson ? "stopped" : "resumable",
        pinned: !stoppedByPerson,
        stopCause: stoppedByPerson ? "person_stop" : "gateway_shutdown",
        recordJson: JSON.stringify({
          goal: record.goal,
          context: record.context,
          depth: record.depth,
          role: record.role,
          live_log_path: record.live_log_path,
        }),
      })
    } catch (error) {
      void errText(error)
    }
  }

  listChildren(parentSessionId?: string): HermesDelegationChildRecord[] {
    return [...this.children.values()]
      .map((c) => c.record)
      .filter((r) => parentSessionId === undefined || r.parent_session_id === parentSessionId || this.isDescendantOfSession(r.subagent_id, parentSessionId))
      .map((r) => structuredClone(r))
  }

  private isDescendantOfSession(subagentId: string, sessionId: string): boolean {
    let cursor: ActiveChild | undefined = this.children.get(subagentId)
    const seen = new Set<string>()
    while (cursor !== undefined && !seen.has(cursor.record.subagent_id)) {
      seen.add(cursor.record.subagent_id)
      if (cursor.record.parent_session_id === sessionId) return true
      const parentId = cursor.record.parent_subagent_id
      cursor = parentId !== null ? this.children.get(parentId) : undefined
    }
    return false
  }

  getChild(subagentId: string): HermesDelegationChildRecord | null {
    const child = this.children.get(subagentId)
    return child !== undefined ? structuredClone(child.record) : null
  }

  steer(subagentId: string, message: string): HermesCronResultLike {
    const child = this.children.get(subagentId)
    if (child === undefined) return { ok: false, code: "hermes_delegation_child_not_found", error: `hermes_delegation_child_not_found: no child '${subagentId}'` }
    if (child.record.status === "running" || child.record.status === "queued") {
      child.record.steer_messages.push(message)
      this.appendLiveLog(child.record, `[steer] ${message}`)
      return { ok: true, delivered: true, subagent_id: subagentId }
    }
    child.record.missed_steer.push(message)
    return { ok: true, delivered: false, missed_steer: true, subagent_id: subagentId }
  }

  stop(subagentId: string, reason = "stopped via delegate_task stop"): Record<string, unknown> {
    const child = this.children.get(subagentId)
    if (child === undefined) return { ok: true, dismissed: true, subagent_id: subagentId }
    child.controller.abort()
    this.appendLiveLog(child.record, `[stop] ${reason}`)
    if (child.record.status === "running" || child.record.status === "queued") {
      child.record.status = "interrupted"
      child.record.exit_reason = "interrupted"
      child.record.updated_at_ms = this.nowMs()
      this.pinResumable(child.record, true)
      this.recordLedger(child.record, "interrupted")
    }
    return { ok: true, stopped: true, subagent_id: subagentId }
  }

  async waitForDelegation(delegationId: string): Promise<HermesDelegationChildRecord[]> {
    const pending = [...this.children.values()].filter((c) => c.record.delegation_id === delegationId && c.promise !== null).map((c) => c.promise!)
    await Promise.allSettled(pending)
    return this.listChildren().filter((r) => r.delegation_id === delegationId)
  }

  async spawnBatch(input: {
    tasks: readonly Record<string, unknown>[]
    parentSessionId: string
    parentDepth: number
    parentSubagentId?: string | null
    sessionKind?: string
    /** Caller (W5 shell G02 plan) already decided synchronous delivery. */
    forceSynchronous?: boolean
  }): Promise<Record<string, unknown>> {
    const cfg = this.config
    const warnings = this.warnedOverDefault ? [] : [...cfg.warnings]
    this.warnedOverDefault = true
    if (input.tasks.length > cfg.maxConcurrentChildren) {
      return { ok: false, code: "hermes_delegation_batch_too_large", error: `hermes_delegation_batch_too_large: batch of ${input.tasks.length} exceeds max_concurrent_children ${cfg.maxConcurrentChildren}; split the batch or raise the cap`, warnings }
    }
    if (input.parentDepth >= cfg.maxSpawnDepth && input.parentDepth > 0) {
      return { ok: false, code: "hermes_delegation_depth_exceeded", error: `hermes_delegation_depth_exceeded: depth ${input.parentDepth} reached max_spawn_depth ${cfg.maxSpawnDepth}; children here are leaves and hold no delegate_task`, warnings }
    }
    if ((input.sessionKind ?? this.deps.sessionKind) === "oneshot" && cfg.oneshotMaxChildren > 0 && this.activeCount + input.tasks.length > cfg.oneshotMaxChildren) {
      return { ok: false, code: "hermes_delegation_oneshot_cap", error: `hermes_delegation_oneshot_cap: one-shot sessions cap total children at ${cfg.oneshotMaxChildren}`, warnings }
    }
    for (const [index, task] of input.tasks.entries()) {
      const goal = typeof task["goal"] === "string" ? (task["goal"] as string).trim() : ""
      if (goal === "" || PLACEHOLDER_GOALS.has(goal.toLowerCase())) {
        return { ok: false, code: "hermes_delegation_placeholder_goal", error: `hermes_delegation_placeholder_goal: task ${index} goal is empty or a placeholder; refused before spawn`, warnings }
      }
      const images = Array.isArray(task["images"]) ? task["images"] : []
      if (images.length > HERMES_DELEGATION_MAX_IMAGES_PER_TASK) {
        return { ok: false, code: "hermes_delegation_images_too_many", error: `hermes_delegation_images_too_many: task ${index} carries ${images.length} images (max ${HERMES_DELEGATION_MAX_IMAGES_PER_TASK})`, warnings }
      }
      if (task["output_schema"] !== undefined && !isRecord(task["output_schema"])) {
        return { ok: false, code: "hermes_delegation_output_schema_invalid", error: `hermes_delegation_output_schema_invalid: task ${index} output_schema must be a JSON Schema object; whole call refused before spawn`, warnings }
      }
      const routed = this.backendsRegistry.route(cfg.configuredBackend, task)
      if (!routed.ok) {
        return { ok: false, code: routed.code, error: routed.error, warnings }
      }
    }
    if (this.deps.runDelegateChild === undefined) {
      return { ok: false, code: "hermes_delegation_runner_missing", error: `hermes_delegation_runner_missing: spawn requires the injected dep '${HERMES_DELEGATION_RUNNER_DEP}'; refused instead of inventing a child`, missingDep: HERMES_DELEGATION_RUNNER_DEP, warnings }
    }
    const delivery = planDelegateDelivery({ depth: input.parentDepth, independentCompletions: cfg.independentCompletions, tasks: input.tasks })
    const delegationId = this.newId("delegation")
    const atCapacity = this.activeCount + input.tasks.length > cfg.maxConcurrentChildren
    const mode = delivery.mode === "background" && !atCapacity && input.forceSynchronous !== true ? "background" : "synchronous"
    const created: ActiveChild[] = []
    input.tasks.forEach((task, index) => {
      const goal = String(task["goal"])
      const context = typeof task["context"] === "string" ? (task["context"] as string) : ""
      const routeToolsets = Array.isArray(task["toolsets"]) ? (task["toolsets"] as unknown[]).filter((t): t is string => typeof t === "string") : undefined
      const role = hermesDelegationChildRole({ parentDepth: input.parentDepth, maxSpawnDepth: cfg.maxSpawnDepth, orchestratorEnabled: cfg.orchestratorEnabled, routeToolsets })
      const record: HermesDelegationChildRecord = {
        subagent_id: this.newId("subagent"),
        delegation_id: delegationId,
        task_index: index,
        goal,
        context,
        group: typeof task["group"] === "string" ? (task["group"] as string) : null,
        role,
        depth: input.parentDepth + 1,
        status: "queued",
        parent_session_id: input.parentSessionId,
        parent_subagent_id: input.parentSubagentId ?? null,
        live_log_path: this.liveLogPath(delegationId, index),
        summary: null,
        error: null,
        exit_reason: null,
        schema_valid: null,
        schema_errors: [],
        tool_trace: [],
        tokens: null,
        cost_usd: null,
        truncated: false,
        steer_messages: [],
        missed_steer: [],
        created_at_ms: this.nowMs(),
        updated_at_ms: this.nowMs(),
      }
      // Pre-create the live transcript so a tail can attach mid-run (D10).
      try {
        mkdirSync(join(this.home(), "cache", "delegation", "live", delegationId), { recursive: true, mode: 0o700 })
        atomicWriteHermesCronJson(record.live_log_path, { created: true })
      } catch (error) {
        void errText(error)
      }
      const child: ActiveChild = { record, controller: new AbortController(), promise: null, task, routeToolsets }
      this.children.set(record.subagent_id, child)
      created.push(child)
      this.appendLiveLog(record, `[dispatch] depth=${record.depth} role=${record.role} goal=${goal.slice(0, 120)}`)
      this.recordLedger(record, "dispatched")
    })

    const runOne = async (child: ActiveChild): Promise<HermesDelegationChildRecord> => {
      this.activeCount += 1
      try {
        return await this.runChild(child)
      } finally {
        this.activeCount -= 1
      }
    }

    if (mode === "background") {
      for (const child of created) child.promise = runOne(child)
      const units = delivery.mode === "background" ? delivery.units : []
      return {
        ok: true,
        mode,
        delegation_id: delegationId,
        delivery,
        units,
        warnings,
        children: created.map((c) => ({ subagent_id: c.record.subagent_id, task_index: c.record.task_index, live_log_path: c.record.live_log_path, status: c.record.status })),
      }
    }
    const results = atCapacity && created.length > 1
      ? await (async () => {
          const out: HermesDelegationChildRecord[] = []
          for (const child of created) out.push(await runOne(child))
          return out
        })()
      : await Promise.all(created.map((child) => runOne(child)))
    const everyFailed = results.length > 0 && results.every((r) => r.status === "error" || r.status === "interrupted" || r.status === "failed")
    return {
      ok: !everyFailed,
      mode: atCapacity && delivery.mode === "background" ? "synchronous-at-capacity" : mode,
      delegation_id: delegationId,
      delivery,
      warnings,
      results: results.map(serializeChildResult),
      status: everyFailed ? "error" : "completed",
    }
  }

  private async runChild(child: ActiveChild): Promise<HermesDelegationChildRecord> {
    const record = child.record
    const runner = this.deps.runDelegateChild!
    record.status = "running"
    record.updated_at_ms = this.nowMs()
    const task = child.task
    const toolSurface = resolveHermesChildToolsets({
      parentToolsets: this.deps.parentToolsets ?? ["delegate_task", "clarify", "memory", "send_message", "cronjob_manage", "delegation", "kanban", "read_file"],
      role: record.role,
      routeToolsets: child.routeToolsets,
      inheritMcpToolsets: this.deps.inheritMcpToolsets,
      parentMcpToolsets: this.deps.parentMcpToolsets,
    })
    const invoke = (context: string, goal: string): Promise<HermesDelegateChildResult> => runner({
      goal,
      context,
      outputSchema: isRecord(task["output_schema"]) ? task["output_schema"] : null,
      images: Array.isArray(task["images"]) ? (task["images"] as unknown[]).filter((i): i is string => typeof i === "string") : [],
      group: record.group,
      role: record.role,
      depth: record.depth,
      toolsets: toolSurface.toolsets,
      subagentId: record.subagent_id,
      delegationId: record.delegation_id,
      parentSessionId: record.parent_session_id,
      taskIndex: record.task_index,
      signal: child.controller.signal,
      isCancelled: () => child.controller.signal.aborted,
      steerMessages: [...record.steer_messages],
      childTimeoutSeconds: this.config.childTimeoutSeconds,
    })
    try {
      this.appendLiveLog(record, `[start] ${record.goal}`)
      let result = await invoke(record.context, record.goal)
      let rawText = result.output ?? result.summary ?? ""
      const schema = task["output_schema"]
      if (isRecord(schema) && result.status !== "error" && !child.controller.signal.aborted) {
        let verdict = validateDelegateOutput(schema, rawText)
        if (!verdict.schemaValid) {
          // One bounded correction retry (D12); raw text survives either way.
          this.appendLiveLog(record, `[correction-retry] ${verdict.schemaErrors.join("; ")}`)
          const retry = await invoke(`${record.context}\n[correction retry] previous output failed the output_schema (${verdict.schemaErrors.join("; ")}); return JSON matching the schema`, record.goal)
          repeatCheck(retry)
          const retryText = retry.output ?? retry.summary ?? ""
          const retryVerdict = validateDelegateOutput(schema, retryText)
          if (retryVerdict.schemaValid || retry.status === undefined || retry.status === "completed") {
            result = retry
            rawText = retryText
            verdict = retryVerdict
          }
        }
        record.schema_valid = verdict.schemaValid
        record.schema_errors = verdict.schemaErrors
        rawText = verdict.summary
      }
      if (child.controller.signal.aborted) {
        record.status = child.record.status === "interrupted" ? "interrupted" : "interrupted"
        record.exit_reason = "interrupted"
        record.error = "interrupted"
        record.summary = rawText !== "" ? rawText : null
      } else if (result.status === "error" || result.status === "failed") {
        record.status = "error"
        record.exit_reason = result.exitReason ?? "error"
        record.error = result.error ?? "child failed"
        record.summary = rawText !== "" ? rawText : null
      } else if (result.status === "timeout") {
        record.status = "timeout"
        record.exit_reason = "timeout"
        record.error = result.error ?? "child timed out"
        record.summary = rawText !== "" ? rawText : null
      } else {
        record.status = "completed"
        record.exit_reason = result.exitReason ?? "completed"
        record.summary = rawText
      }
      record.tool_trace = Array.isArray(result.toolTrace) ? result.toolTrace : []
      record.tokens = typeof result.tokens === "number" ? result.tokens : null
      record.cost_usd = typeof result.costUsd === "number" ? result.costUsd : null
      record.truncated = result.truncated === true
      record.updated_at_ms = this.nowMs()
      this.appendLiveLog(record, `[${record.status}] ${String(record.summary ?? record.error ?? "").slice(0, 200)}`)
      this.pinResumable(record, record.status === "interrupted" && record.error !== null)
      this.recordLedger(record, record.status)
      return structuredClone(record)
    } catch (error) {
      record.status = child.controller.signal.aborted ? "interrupted" : "error"
      record.exit_reason = child.controller.signal.aborted ? "interrupted" : "error"
      record.error = errText(error)
      record.updated_at_ms = this.nowMs()
      this.appendLiveLog(record, `[error] ${record.error}`)
      this.recordLedger(record, record.status)
      return structuredClone(record)
    }
  }

  async continueChild(subagentId: string, message?: string): Promise<Record<string, unknown>> {
    const child = this.children.get(subagentId)
    if (child === undefined) return { ok: false, code: "hermes_delegation_child_not_found", error: `hermes_delegation_child_not_found: no resumable child '${subagentId}'` }
    if (this.deps.runDelegateChild === undefined) {
      return { ok: false, code: "hermes_delegation_runner_missing", error: `hermes_delegation_runner_missing: continue requires dep '${HERMES_DELEGATION_RUNNER_DEP}'`, missingDep: HERMES_DELEGATION_RUNNER_DEP }
    }
    const record = child.record
    if (message !== undefined && message !== "") record.context = `${record.context}\n[continue] ${message}`
    record.status = "queued"
    record.error = null
    const result = await this.runChild(child)
    return { ok: result.status === "completed", result: serializeChildResult(result) }
  }
}

function repeatCheck(_result: HermesDelegateChildResult): void {
  void _result
}

export type HermesCronResultLike = Record<string, unknown>

export function serializeChildResult(record: HermesDelegationChildRecord): Record<string, unknown> {
  return {
    task_index: record.task_index,
    subagent_id: record.subagent_id,
    status: record.status,
    summary: record.summary,
    error: record.error,
    exit_reason: record.exit_reason,
    schema_valid: record.schema_valid,
    schema_errors: record.schema_errors,
    tool_trace: record.tool_trace,
    tokens: record.tokens,
    cost_usd: record.cost_usd,
    truncated: record.truncated,
    live_log_path: record.live_log_path,
    group: record.group,
  }
}

/** Service object backing the W5 `delegate_task` shell (`hermes-delegation-service`). */
export function createHermesDelegationService(deps: HermesDelegationDeps = {}): {
  delegate: (args: Record<string, unknown>) => Promise<unknown>
  spawn: (args: Record<string, unknown>) => Promise<unknown>
  execute: (args: Record<string, unknown>) => Promise<unknown>
  service: HermesDelegationService
} {
  const service = new HermesDelegationService(deps)
  const delegate = async (args: Record<string, unknown>): Promise<unknown> => {
    const normalized = normalizeDelegateTaskArgs(args)
    const maxBatch = service.config.maxConcurrentChildren
    const argError = delegateTaskArgsError(normalized, maxBatch)
    if (argError !== undefined) {
      return { ok: false, code: "hermes_delegate_task_args_refused", error: argError, tool: "delegate_task" }
    }
    const depth = typeof args["depth"] === "number" ? (args["depth"] as number) : 0
    const sessionID = typeof args["sessionID"] === "string" ? (args["sessionID"] as string) : typeof args["session_id"] === "string" ? (args["session_id"] as string) : "delegation-parent"
    const parentSubagentId = typeof args["subagent_id"] === "string" && normalized.action === "spawn" ? undefined : typeof args["parent_subagent_id"] === "string" ? (args["parent_subagent_id"] as string) : null
    switch (normalized.action) {
      case "list":
        return { ok: true, children: service.listChildren(sessionID) }
      case "steer": {
        return { ok: true, ...(service.steer(normalized.subagentId ?? "", normalized.message ?? "") as Record<string, unknown>) }
      }
      case "stop":
        return service.stop(normalized.subagentId ?? "")
      case "continue": {
        const continued = await service.continueChild(normalized.subagentId ?? "", normalized.message)
        return continued
      }
      default: {
        const shellDelivery = isRecord(args["delivery"]) ? (args["delivery"] as Record<string, unknown>) : null
        const spawned = await service.spawnBatch({
          tasks: normalized.tasks,
          parentSessionId: sessionID,
          parentDepth: depth,
          parentSubagentId,
          sessionKind: typeof args["sessionKind"] === "string" ? (args["sessionKind"] as string) : undefined,
          forceSynchronous: shellDelivery?.["mode"] === "synchronous",
        })
        return { tool: "delegate_task", ...spawned }
      }
    }
  }
  return { delegate, spawn: delegate, execute: delegate, service }
}

export function parseHermesDelegationConfig(input: unknown): Record<string, unknown> {
  if (input !== null && typeof input === "object" && !Array.isArray(input)) {
    return input as Record<string, unknown>
  }
  return {}
}

export interface HermesDelegationFeatureDeps extends HermesDelegationDeps {}

export function createHermesDelegationFeature(deps: HermesDelegationFeatureDeps = {}): MicroFeature<Record<string, unknown>> {
  return defineFeature<Record<string, unknown>>({
    name: "hermes-delegation",
    apiVersion: 1,
    provides: ["hermes-delegation", "hermes-delegation-service"],
    configSchema: { parse: parseHermesDelegationConfig },
    init(ctx: FeatureContext<Record<string, unknown>>) {
      const home = deps.profileHome ?? join(ctx.paths.dataDir, "hermes")
      const wrapper = createHermesDelegationService({ ...deps, profileHome: home })
      ctx.services.set("hermes-delegation", wrapper)
      ctx.services.set("hermes-delegation-service", wrapper)
      ctx.log("hermes-delegation ready", { profileHome: home, maxConcurrentChildren: wrapper.service.config.maxConcurrentChildren, maxSpawnDepth: wrapper.service.config.maxSpawnDepth })
      return {}
    },
  })
}
