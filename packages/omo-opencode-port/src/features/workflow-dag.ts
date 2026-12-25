import { createHash } from "node:crypto"
import { defineFeature, type FeatureContext, type MicroFeature } from "../kernel/micro-feature.ts"
export type DagNodeStatus = "pending" | "running" | "completed" | "failed" | "cancelled"
export interface DagNode { id: string; label: string; dependsOn: string[]; status: DagNodeStatus; attempts: number; prompt?: string }
export interface DagNodeInput { id: string; label?: string; dependsOn?: readonly string[]; prompt?: string }
export interface DagSnapshot { nodes: DagNode[]; counts: Record<DagNodeStatus, number> }
export interface SessionRunRequest { workflowId: string; nodeId: string; label: string; prompt: string; dependsOn: string[]; attempt: number; sessionID?: string; parentSessionID?: string; context?: string }
export interface SessionRunOutcome { nodeId: string; status: DagNodeStatus; sessionID?: string; output?: string; error?: string }
export interface SessionRunnerPortObject {
  run?: (request: SessionRunRequest) => Promise<unknown>
  execute?: (request: SessionRunRequest) => Promise<unknown>
  runNode?: (request: SessionRunRequest) => Promise<unknown>
  executeNode?: (request: SessionRunRequest) => Promise<unknown>
  start?: (request: SessionRunRequest) => Promise<unknown>
  promptAsync?: (request: SessionRunRequest) => Promise<unknown>
  prompt?: (request: SessionRunRequest) => Promise<unknown>
  session?: { promptAsync?: (request: SessionRunRequest) => Promise<unknown>; prompt?: (request: SessionRunRequest) => Promise<unknown> }
  client?: { session?: { promptAsync?: (request: SessionRunRequest) => Promise<unknown>; prompt?: (request: SessionRunRequest) => Promise<unknown> } }
}
export type SessionRunnerPort = ((request: SessionRunRequest) => Promise<unknown>) | SessionRunnerPortObject
function isRecord(v: unknown): v is Record<string, unknown> { return typeof v === "object" && v !== null && !Array.isArray(v) }
function str(v: unknown): string | undefined { return typeof v === "string" && v.length > 0 ? v : undefined }
function strList(v: unknown): string[] { return Array.isArray(v) ? v.filter((x): x is string => typeof x === "string") : [] }
function num(v: unknown, fallback: number): number { const p = typeof v === "number" ? v : Number(v); return Number.isFinite(p) ? Math.trunc(p) : fallback }
function cloneNode(n: DagNode): DagNode { return { ...n, dependsOn: [...n.dependsOn] } }
function sameSet(a: readonly string[], b: readonly string[]): boolean { const l = [...a].sort(), r = [...b].sort(); return l.length === r.length && l.every((v, i) => v === r[i]) }
function canonical(v: unknown, key?: string): string {
  if (Array.isArray(v)) {
    const items = key === "dependsOn" && v.every((x) => typeof x === "string") ? [...v].sort() : v
    return `[${items.map((x) => canonical(x)).join(",")}]`
  }
  if (isRecord(v)) return `{${Object.keys(v).sort().filter((k) => v[k] !== undefined).map((k) => `${JSON.stringify(k)}:${canonical(v[k], k)}`).join(",")}}`
  return JSON.stringify(v) ?? "null"
}
export function fingerprint(definition: unknown): string { return createHash("sha256").update(canonical(definition)).digest("hex") }
function graphErrors(graph: ReadonlyMap<string, readonly string[]>): string[] {
  const errors: string[] = []
  for (const [id, deps] of graph) for (const d of deps) {
    if (d === id) errors.push(`node ${id} depends on itself`)
    else if (!graph.has(d)) errors.push(`node ${id} depends on missing node ${d}`)
  }
  const state = new Map<string, "visiting" | "done">()
  const stack: string[] = []
  const visit = (id: string): void => {
    state.set(id, "visiting"); stack.push(id)
    for (const d of graph.get(id) ?? []) {
      if (!graph.has(d) || d === id) continue
      const s = state.get(d)
      if (s === "visiting") { const i = stack.indexOf(d); errors.push(`dependency cycle: ${[...stack.slice(i), d].join(" -> ")}`) }
      else if (!s) visit(d)
    }
    stack.pop(); state.set(id, "done")
  }
  for (const id of graph.keys()) if (!state.has(id)) visit(id)
  return [...new Set(errors)]
}
export type RunnerFn = (request: SessionRunRequest) => Promise<unknown>
export interface WorkflowDagFeatureDeps {
  runSession?: RunnerFn
  sleep?: (ms: number) => Promise<void>
  now?: () => number
  pollIntervalMs?: number
  maxPolls?: number
  sessionTitlePrefix?: string
}
function resolveSessionRunner(candidate: unknown): RunnerFn | undefined {
  if (typeof candidate === "function") return candidate as RunnerFn
  if (!isRecord(candidate)) return undefined
  for (const name of ["run", "execute", "runNode", "executeNode", "start", "promptAsync", "prompt"]) {
    const fn = candidate[name]
    if (typeof fn === "function") return (request) => (fn as (this: unknown, r: SessionRunRequest) => Promise<unknown>).call(candidate, request)
  }
  const client = candidate["client"]
  const nested = [candidate["session"], isRecord(client) ? client["session"] : undefined]
  for (const session of nested) {
    if (!isRecord(session)) continue
    for (const name of ["promptAsync", "prompt"]) {
      const fn = session[name]
      if (typeof fn === "function") return (request) => (fn as (this: unknown, r: SessionRunRequest) => Promise<unknown>).call(session, request)
    }
  }
  return undefined
}
interface SteerRequest { workflowId: string; nodeId: string; message: string; sessionID?: string }
function resolveSteer(candidate: unknown): ((request: SteerRequest) => Promise<unknown>) | undefined {
  if (!isRecord(candidate)) return undefined
  for (const name of ["steer", "send", "guide", "sendMessage"]) {
    const fn = candidate[name]
    if (typeof fn === "function") return (request) => (fn as (this: unknown, r: SteerRequest) => Promise<unknown>).call(candidate, request)
  }
  return undefined
}
function interpretRunResult(nodeId: string, value: unknown): SessionRunOutcome {
  if (typeof value === "string" && value.length > 0) return { nodeId, status: "completed", output: value.slice(0, 2000) }
  if (!isRecord(value)) return { nodeId, status: "completed" }
  const statusRaw = str(value["status"]) ?? str(value["state"])
  const sessionID = str(value["sessionID"]) ?? str(value["sessionId"])
  const outputRaw = value["output"] ?? value["result"] ?? value["text"]
  const output = typeof outputRaw === "string" && outputRaw.length > 0 ? outputRaw.slice(0, 2000) : undefined
  const errRaw = value["error"]
  let errStr: string | undefined
  if (typeof errRaw === "string" && errRaw.length > 0) errStr = errRaw
  else if (errRaw !== undefined && errRaw !== null && errRaw !== false) { try { errStr = JSON.stringify(errRaw) } catch { errStr = String(errRaw) } }
  const st = statusRaw?.toLowerCase()
  let status: DagNodeStatus = "completed"
  if (st && ["failed", "error", "errored", "failure"].includes(st)) status = "failed"
  else if (st && ["cancelled", "canceled", "aborted"].includes(st)) status = "cancelled"
  else if (st && ["running", "pending", "queued", "active", "in_progress", "in-progress"].includes(st)) status = "running"
  else if (errStr) status = "failed"
  else if (value["ok"] === false) status = "failed"
  return { nodeId, status, ...(sessionID ? { sessionID } : {}), ...(output ? { output } : {}), ...(status === "failed" && errStr ? { error: errStr } : {}) }
}
interface InheritedModelRef { providerID?: string; id: string; variant?: string }
type CreateSessionFn = (input: { body: { title: string; parentID?: string; model?: InheritedModelRef } }) => Promise<unknown>
type SessionMessagesFn = (input: { path: { id: string } }) => Promise<unknown>
type SessionGetFn = (input: { path: { id: string } }) => Promise<unknown>
function resolveSessionCreate(client: unknown): CreateSessionFn | undefined {
  if (!isRecord(client)) return undefined
  const session = client["session"]
  if (!isRecord(session)) return undefined
  const fn = session["create"]
  if (typeof fn !== "function") return undefined
  return (input) => (fn as (this: unknown, i: { body: { title: string; parentID?: string; model?: InheritedModelRef } }) => Promise<unknown>).call(session, input)
}
function resolveSessionGet(client: unknown): SessionGetFn | undefined {
  if (!isRecord(client)) return undefined
  const session = client["session"]
  if (!isRecord(session)) return undefined
  const fn = session["get"]
  if (typeof fn !== "function") return undefined
  return (input) => (fn as (this: unknown, i: { path: { id: string } }) => Promise<unknown>).call(session, input)
}
function modelRefParts(id: string | undefined, providerID: string | undefined, variant: string | undefined): InheritedModelRef | undefined {
  if (!id) return undefined
  return { ...(providerID ? { providerID } : {}), id, ...(variant ? { variant } : {}) }
}
function modelRefFromValue(value: unknown): InheritedModelRef | undefined {
  if (typeof value === "string" && value.length > 0) {
    const slash = value.indexOf("/")
    return slash > 0 ? { providerID: value.slice(0, slash), id: value.slice(slash + 1) } : { id: value }
  }
  if (!isRecord(value)) return undefined
  return modelRefParts(str(value["id"]) ?? str(value["modelID"]) ?? str(value["modelId"]), str(value["providerID"]) ?? str(value["providerId"]), str(value["variant"]))
}
function modelRefFromParentRecord(record: Record<string, unknown>): InheritedModelRef | undefined {
  const nested = modelRefFromValue(record["model"])
  if (nested) return nested
  // Flat shape: modelID/providerID at the top level. The record id is the
  // session id, never a model id, so it is deliberately not consulted here.
  return modelRefParts(str(record["modelID"]) ?? str(record["modelId"]), str(record["providerID"]) ?? str(record["providerId"]), str(record["variant"]))
}
function modelRefFromParent(raw: unknown): InheritedModelRef | undefined {
  // Unwrap tolerance mirrors remote-sessions unwrapSessionRecord: a parent
  // record may arrive direct, under data, or under session.
  let cur: unknown = raw
  for (let depth = 0; depth < 4; depth += 1) {
    if (!isRecord(cur)) return undefined
    const found = modelRefFromParentRecord(cur)
    if (found) return found
    const next = cur["data"] ?? cur["session"]
    if (next === undefined || next === cur) return undefined
    cur = next
  }
  return undefined
}
function resolveSessionMessages(client: unknown): SessionMessagesFn | undefined {
  if (!isRecord(client)) return undefined
  const session = client["session"]
  if (!isRecord(session)) return undefined
  const fn = session["messages"]
  if (typeof fn !== "function") return undefined
  return (input) => (fn as (this: unknown, i: { path: { id: string } }) => Promise<unknown>).call(session, input)
}
function sessionIdFromCreateResult(raw: unknown): string | undefined {
  let cur: unknown = raw
  for (let depth = 0; depth < 5; depth += 1) {
    if (typeof cur === "string" && cur.length > 0) return cur
    if (!isRecord(cur)) return undefined
    const id = str(cur["id"]) ?? str(cur["sessionID"]) ?? str(cur["sessionId"])
    if (id) return id
    cur = cur["data"] ?? cur["session"]
    if (cur === undefined) return undefined
  }
  return undefined
}
function messageList(raw: unknown): unknown[] {
  let cur: unknown = raw
  for (let depth = 0; depth < 5; depth += 1) {
    if (Array.isArray(cur)) return cur
    if (!isRecord(cur)) return []
    const next = cur["data"] ?? cur["messages"]
    if (next === undefined) return []
    cur = next
  }
  return []
}
function errorText(v: unknown): string | undefined {
  if (v === undefined || v === null || v === false || v === "") return undefined
  if (typeof v === "string") return v
  if (isRecord(v)) { const m = str(v["message"]); if (m) return m }
  try { const s = JSON.stringify(v); return s ?? String(v) } catch { return String(v) }
}
type AssistantVerdict = { kind: "finished"; output?: string } | { kind: "error"; error: string } | { kind: "pending" }
function assistantOutput(info: Record<string, unknown>, raw: Record<string, unknown>): string | undefined {
  const parts = info["parts"] ?? raw["parts"]
  if (Array.isArray(parts)) {
    const texts: string[] = []
    for (const part of parts) {
      if (!isRecord(part)) continue
      const text = str(part["text"]) ?? str(part["content"])
      if (text) texts.push(text)
    }
    if (texts.length > 0) return texts.join("")
  }
  return str(info["text"]) ?? str(raw["text"]) ?? str(info["output"]) ?? str(raw["output"]) ?? str(info["content"]) ?? str(raw["content"])
}
function classifyLastAssistant(messages: readonly unknown[]): AssistantVerdict {
  for (let i = messages.length - 1; i >= 0; i -= 1) {
    const raw = messages[i]
    if (!isRecord(raw)) continue
    const info = isRecord(raw["info"]) ? raw["info"] : raw
    const role = str(info["role"]) ?? str(raw["role"]) ?? str(info["type"]) ?? str(raw["type"])
    if (role !== "assistant") continue
    const err = errorText(info["error"]) ?? errorText(raw["error"])
    if (err) return { kind: "error", error: err }
    const finish = info["finish"] ?? raw["finish"]
    if (typeof finish === "string" && ["tool-calls", "tool_call", "tool_calls", "tool-use", "function-calling"].includes(finish.trim().toLowerCase())) return { kind: "pending" }
    const time = isRecord(info["time"]) ? info["time"] : isRecord(raw["time"]) ? raw["time"] : undefined
    const completedAt = info["completedAt"] ?? raw["completedAt"]
    const completed = info["completed"] ?? raw["completed"]
    const statusVal = str(info["status"]) ?? str(raw["status"])
    const finished = (typeof finish === "string" && finish.length > 0) || finish === true
      || (time !== undefined && time["completed"] !== undefined && time["completed"] !== null)
      || typeof completedAt === "number"
      || typeof completed === "number" || completed === true
      || (statusVal !== undefined && ["completed", "complete", "done", "finished"].includes(statusVal.toLowerCase()))
    if (!finished) return { kind: "pending" }
    const output = assistantOutput(info, raw)
    return { kind: "finished", ...(output ? { output } : {}) }
  }
  return { kind: "pending" }
}
interface TaskLedgerTransport {
  create: (input: { title: string; prompt: string; id?: string; dependsOn?: string[]; parentSessionID?: string }) => Promise<unknown> | unknown
  poll: (id: string) => Promise<unknown> | unknown
}
function resolveTaskLedger(candidate: unknown): TaskLedgerTransport | undefined {
  if (!isRecord(candidate)) return undefined
  const createRaw = candidate["create"] ?? candidate["createTask"]
  if (typeof createRaw !== "function") return undefined
  let pollName: string | undefined
  for (const name of ["get", "output", "getOutput", "taskOutput", "getTask"]) {
    if (typeof candidate[name] === "function") { pollName = name; break }
  }
  if (!pollName) return undefined
  const pollRaw = candidate[pollName]
  if (typeof pollRaw !== "function") return undefined
  const createFn = createRaw as (this: unknown, i: { title: string; prompt: string; id?: string; dependsOn?: string[]; parentSessionID?: string }) => Promise<unknown> | unknown
  const pollFn = pollRaw as (this: unknown, i: string) => Promise<unknown> | unknown
  return {
    create: (input) => createFn.call(candidate, input),
    poll: (id) => pollFn.call(candidate, id),
  }
}
type TaskPollVerdict =
  | { kind: "completed"; output?: string; sessionID?: string }
  | { kind: "failed"; error: string; sessionID?: string }
  | { kind: "cancelled"; sessionID?: string }
  | { kind: "pending" }
function classifyTaskRecord(taskId: string, raw: unknown): TaskPollVerdict {
  if (!isRecord(raw)) return { kind: "pending" }
  const statusRaw = str(raw["status"]) ?? str(raw["state"])
  const sessionID = str(raw["sessionID"]) ?? str(raw["sessionId"])
  const resultRaw = raw["result"] ?? raw["output"] ?? raw["text"] ?? raw["content"]
  const result = typeof resultRaw === "string" && resultRaw.length > 0 ? resultRaw.slice(0, 2000) : undefined
  const err = errorText(raw["error"])
  const st = statusRaw?.toLowerCase()
  if (st && ["completed", "complete", "done", "succeeded", "success", "finished"].includes(st)) {
    return { kind: "completed", ...(sessionID ? { sessionID } : {}), ...(result ? { output: result } : {}) }
  }
  if (st && ["failed", "error", "errored", "failure"].includes(st)) {
    return { kind: "failed", error: err ?? result ?? `task ${taskId} failed`, ...(sessionID ? { sessionID } : {}) }
  }
  if (st && ["cancelled", "canceled", "aborted"].includes(st)) return { kind: "cancelled", ...(sessionID ? { sessionID } : {}) }
  if (err) return { kind: "failed", error: err, ...(sessionID ? { sessionID } : {}) }
  return { kind: "pending" }
}
interface DefaultRunnerInput {
  client: unknown
  injector: FeatureContext["injector"] | undefined
  log?: (msg: string, meta?: Record<string, unknown>) => void
  services?: Map<string, unknown>
  sleep?: (ms: number) => Promise<void>
  now?: () => number
  pollIntervalMs?: number
  maxPolls?: number
  sessionTitlePrefix?: string
}
const DEFAULT_POLL_INTERVAL_MS = 250
const DEFAULT_MAX_POLLS = 240
function buildDefaultSessionRunner(input: DefaultRunnerInput): RunnerFn {
  const sleepFn = input.sleep ?? ((ms: number) => new Promise<void>((resolve) => { setTimeout(resolve, ms) }))
  const nowFn = input.now ?? Date.now
  const pollIntervalMs = typeof input.pollIntervalMs === "number" && Number.isFinite(input.pollIntervalMs) && input.pollIntervalMs > 0 ? Math.trunc(input.pollIntervalMs) : DEFAULT_POLL_INTERVAL_MS
  const maxPolls = typeof input.maxPolls === "number" && Number.isFinite(input.maxPolls) && input.maxPolls >= 0 ? Math.trunc(input.maxPolls) : DEFAULT_MAX_POLLS
  const prefix = input.sessionTitlePrefix && input.sessionTitlePrefix.length > 0 ? input.sessionTitlePrefix : "workflow-dag"
  // Task ids created through the task-ledger transport whose create call is
  // still in flight. The orchestration ledger executes a created task
  // through the "session-runner" service, which is this default runner when
  // workflow-dag registered it. A re-entrant invocation carrying one of
  // these ids is that execution arriving back here while the outer create
  // is still running: it must not create another task (infinite regress),
  // so it falls through to the direct child-session transport below.
  const ledgerTaskIds = new Set<string>()
  let ledgerSeq = 0
  const field = (v: unknown, key: string): string | undefined => (isRecord(v) ? str(v[key]) : undefined)
  // A child created without an explicit model falls back to the host default,
  // which may name a provider the parent session was never launched with. So
  // before a direct create, look the parent up and inherit its model when one
  // is readable. Any lookup failure degrades honestly: create without a model
  // (host default) and log modelInherited:false. SessionRunOutcome carries no
  // metadata field, so the degrade is logged, not added to the outcome shape.
  const inheritParentModel = async (parentID: string | undefined): Promise<InheritedModelRef | undefined> => {
    if (!parentID) return undefined
    const degrade = (reason: string): undefined => {
      try {
        input.log?.(`[workflow-dag] parent model inheritance unavailable for parent session ${parentID}: ${reason}; creating child session without model (host default)`, { parentSessionID: parentID, modelInherited: false, reason })
      } catch { /* logging must never block child creation */ }
      return undefined
    }
    const get = resolveSessionGet(input.client)
    if (!get) return degrade("client.session.get is not a function")
    let raw: unknown
    try {
      raw = await get({ path: { id: parentID } })
    } catch (err) {
      return degrade(`parent session lookup failed: ${err instanceof Error ? err.message : String(err)}`)
    }
    const model = modelRefFromParent(raw)
    if (!model) return degrade("parent session carries no usable model")
    return model
  }
  const runViaTaskLedger = async (
    ledger: TaskLedgerTransport,
    args: { nodeId: string; label: string; text: string; workflowId: string; attempt: number; parentSessionID?: string },
  ): Promise<SessionRunOutcome> => {
    ledgerSeq += 1
    const inputId = `workflow-dag:${args.workflowId}:${args.nodeId}:${args.attempt}:${ledgerSeq}`
    ledgerTaskIds.add(inputId)
    let created: unknown
    try {
      // Prompt delivery for this transport is the create call itself: the
      // ledger stores the prompt and hands it to its own session runner, so
      // ctx.injector must not also deliver it (that would duplicate the
      // delivery and has no child session to target yet).
      created = await ledger.create({ title: args.label, prompt: args.text, id: inputId, ...(args.parentSessionID ? { parentSessionID: args.parentSessionID } : {}) })
    } catch (err) {
      ledgerTaskIds.delete(inputId)
      return { nodeId: args.nodeId, status: "failed", error: `task-ledger create failed for node ${args.nodeId}: ${err instanceof Error ? err.message : String(err)}` }
    }
    const taskId = (typeof created === "string" && created.length > 0 ? created : undefined)
      ?? (isRecord(created) ? str(created["id"]) : undefined)
      ?? inputId
    ledgerTaskIds.add(taskId)
    try {
      const createdSessionID = isRecord(created) ? str(created["sessionID"]) ?? str(created["sessionId"]) : undefined
      const withSession = (sessionID: string | undefined): Record<string, string> => {
        const sid = sessionID ?? createdSessionID
        return sid ? { sessionID: sid } : {}
      }
      const startedAt = nowFn()
      for (let poll = 0; poll < maxPolls; poll += 1) {
        let raw: unknown
        try {
          raw = await ledger.poll(taskId)
        } catch (err) {
          return { nodeId: args.nodeId, status: "failed", ...withSession(undefined), error: `task-ledger poll failed for task ${taskId}: ${err instanceof Error ? err.message : String(err)}` }
        }
        if (raw === undefined || raw === null) {
          return { nodeId: args.nodeId, status: "failed", ...withSession(undefined), error: `task-ledger returned no record for task ${taskId} (node ${args.nodeId})` }
        }
        const verdict = classifyTaskRecord(taskId, raw)
        if (verdict.kind === "completed") {
          return { nodeId: args.nodeId, status: "completed", ...withSession(verdict.sessionID), ...(verdict.output ? { output: verdict.output } : {}) }
        }
        if (verdict.kind === "failed") {
          return { nodeId: args.nodeId, status: "failed", ...withSession(verdict.sessionID), error: verdict.error }
        }
        if (verdict.kind === "cancelled") {
          return { nodeId: args.nodeId, status: "cancelled", ...withSession(verdict.sessionID) }
        }
        if (poll < maxPolls - 1) await sleepFn(pollIntervalMs)
      }
      const waitedMs = nowFn() - startedAt
      return { nodeId: args.nodeId, status: "failed", ...withSession(undefined), error: `outcome_unknown: task ${taskId} for node ${args.nodeId} did not reach a terminal status within poll budget (maxPolls=${maxPolls}, pollIntervalMs=${pollIntervalMs}, waitedMs=${waitedMs})` }
    } finally {
      ledgerTaskIds.delete(inputId)
      ledgerTaskIds.delete(taskId)
    }
  }
  return async (request) => {
    const nodeId = str(request.nodeId) ?? field(request, "taskId") ?? field(request, "id") ?? "unknown"
    const label = str(request.label) ?? field(request, "title") ?? nodeId
    const promptText = request.prompt ?? field(request, "text") ?? ""
    const workflowId = field(request, "workflowId") ?? "unknown"
    const attempt = typeof request.attempt === "number" && Number.isFinite(request.attempt) ? Math.trunc(request.attempt) : 0
    const originTaskId = field(request, "taskId") ?? field(request, "id")
    const viaLedger = originTaskId !== undefined && ledgerTaskIds.has(originTaskId)
    const text = request.context ? `${request.context}\n\n${promptText}` : promptText
    if (!viaLedger) {
      const ledger = resolveTaskLedger(input.services?.get("task-ledger"))
      if (ledger) {
        const parentSessionID = field(request, "parentSessionID") ?? field(request, "parentID") ?? request.sessionID
        return runViaTaskLedger(ledger, { nodeId, label, text, workflowId, attempt, ...(parentSessionID ? { parentSessionID } : {}) })
      }
    }
    const create = resolveSessionCreate(input.client)
    if (!create) throw new Error("host client cannot create child sessions: no child-session transport available (task-ledger service absent or unusable; client.session.create is not a function) (workflow-dag default session-runner)")
    const title = `${prefix}: ${label}`
    // Link the child to the requesting session when known (parentSessionID
    // threaded through the ledger hop wins; a direct runner request carries
    // the parent as sessionID): hosts use parentID for lineage tracking.
    // The ledger inner invocation reaches this same path with parentSessionID
    // on its request (orchestration startExecution forwards the stored
    // parentSessionID), so model inheritance below applies on both transports.
    const parentID = field(request, "parentSessionID") ?? field(request, "parentID") ?? request.sessionID
    // Body model shape is {providerID, id}: clientFromV2 forwards body.model
    // through modelRefOf to the V2 session create (Model.Ref), and the same
    // record is the V1 body.model shape hosts read on this client surface.
    const model = await inheritParentModel(parentID)
    const created = await create({ body: { title, ...(parentID ? { parentID } : {}), ...(model ? { model } : {}) } })
    const childID = sessionIdFromCreateResult(created)
    if (!childID) throw new Error("host client cannot create child sessions: client.session.create returned no session id (workflow-dag default session-runner)")
    const failed = (error: string): SessionRunOutcome => ({ nodeId, status: "failed", sessionID: childID, error })
    const injector = input.injector
    if (!injector || typeof injector.inject !== "function") {
      return failed("workflow-dag default session-runner: prompt gate injector is unavailable, cannot deliver prompt to child session")
    }
    let gate: unknown
    try {
      gate = await injector.inject({ sessionID: childID, text, source: "workflow-dag" })
    } catch (err) {
      return failed(`prompt gate inject failed for child session ${childID}: ${err instanceof Error ? err.message : String(err)}`)
    }
    const gateStatus = isRecord(gate) ? str(gate["status"]) : undefined
    if (gateStatus !== "dispatched") {
      const restored = isRecord(gate) && typeof gate["restored"] === "boolean" ? gate["restored"] : undefined
      const gateError = isRecord(gate) ? errorText(gate["error"]) : undefined
      const detail = [
        `prompt gate did not dispatch prompt to child session ${childID}: status=${gateStatus ?? "unknown"}`,
        ...(restored !== undefined ? [`restored=${restored}`] : []),
        ...(gateError ? [`error=${gateError}`] : []),
      ].join(" ")
      return failed(detail)
    }
    const messages = resolveSessionMessages(input.client)
    if (!messages) return failed("host client cannot poll child session messages: client.session.messages is not a function (workflow-dag default session-runner)")
    const startedAt = nowFn()
    for (let poll = 0; poll < maxPolls; poll += 1) {
      const raw = await messages({ path: { id: childID } })
      const verdict = classifyLastAssistant(messageList(raw))
      if (verdict.kind === "finished") {
        return { nodeId, status: "completed", sessionID: childID, ...(verdict.output ? { output: verdict.output } : {}) }
      }
      if (verdict.kind === "error") return failed(verdict.error)
      if (poll < maxPolls - 1) await sleepFn(pollIntervalMs)
    }
    const waitedMs = nowFn() - startedAt
    return failed(`outcome_unknown: child session ${childID} did not finish within poll budget (maxPolls=${maxPolls}, pollIntervalMs=${pollIntervalMs}, waitedMs=${waitedMs})`)
  }
}
function nodeInputs(v: unknown): DagNodeInput[] {
  if (!Array.isArray(v)) return []
  const out: DagNodeInput[] = []
  for (const item of v) {
    if (!isRecord(item)) continue
    const id = str(item["id"])
    if (!id) continue
    const prompt = str(item["prompt"]) ?? str(item["task"])
    out.push({ id, ...(str(item["label"]) ? { label: str(item["label"]) } : {}), ...(Array.isArray(item["dependsOn"]) ? { dependsOn: strList(item["dependsOn"]) } : {}), ...(prompt ? { prompt } : {}) })
  }
  return out
}
const DAG_STATUSES: readonly DagNodeStatus[] = ["pending", "running", "completed", "failed", "cancelled"]
export class DagEngine {
  static fingerprint(definition: unknown): string { return fingerprint(definition) }
  static fromSnapshot(snapshot: unknown): DagEngine | undefined {
    if (!isRecord(snapshot) || !Array.isArray(snapshot["nodes"])) return undefined
    const engine = new DagEngine()
    for (const item of snapshot["nodes"]) {
      if (!isRecord(item)) continue
      const id = str(item["id"])
      if (!id || engine.nodesById.has(id)) continue
      const rawStatus = item["status"]
      const status: DagNodeStatus = typeof rawStatus === "string" && (DAG_STATUSES as readonly string[]).includes(rawStatus) ? rawStatus as DagNodeStatus : "pending"
      const prompt = str(item["prompt"])
      engine.nodesById.set(id, { id, label: str(item["label"]) ?? id, dependsOn: [...new Set(strList(item["dependsOn"]))], status, attempts: Math.max(0, num(item["attempts"], 0)), ...(prompt ? { prompt } : {}) })
    }
    return engine
  }
  private readonly nodesById = new Map<string, DagNode>()
  constructor(nodes: readonly DagNodeInput[] = []) { for (const n of nodes) this.addNode(n) }
  validate(): string[] { return graphErrors(new Map([...this.nodesById.values()].map((n) => [n.id, n.dependsOn] as const))) }
  addNode(input: DagNodeInput): DagNode {
    const existing = this.nodesById.get(input.id)
    if (existing) return cloneNode(existing)
    const node: DagNode = { id: input.id, label: input.label ?? input.id, dependsOn: [...new Set(input.dependsOn ?? [])], status: "pending", attempts: 0, ...(input.prompt ? { prompt: input.prompt } : {}) }
    this.nodesById.set(node.id, node)
    return cloneNode(node)
  }
  getNode(id: string): DagNode | undefined { const n = this.nodesById.get(id); return n ? cloneNode(n) : undefined }
  setEdge(id: string, dependsOn: readonly string[]): DagNode | undefined {
    const node = this.nodesById.get(id); if (!node) return undefined
    node.dependsOn = [...new Set(dependsOn)]; return cloneNode(node)
  }
  private depsCompleted(node: DagNode): boolean { return node.dependsOn.every((d) => this.nodesById.get(d)?.status === "completed") }
  readyNodes(): DagNode[] { return [...this.nodesById.values()].filter((n) => n.status === "pending" && this.depsCompleted(n)).map(cloneNode) }
  complete(id: string): DagNode | undefined {
    const node = this.nodesById.get(id); if (!node) return undefined
    if (node.status !== "cancelled") node.status = "completed"
    return cloneNode(node) }
  fail(id: string): DagNode | undefined {
    const node = this.nodesById.get(id); if (!node) return undefined
    if (node.status !== "completed" && node.status !== "cancelled") node.status = "failed"
    return cloneNode(node) }
  retry(id: string): DagNode | undefined {
    const node = this.nodesById.get(id); if (!node) return undefined
    if (node.status === "failed" || node.status === "cancelled") { node.attempts += 1; if (this.depsCompleted(node)) node.status = "pending" }
    return cloneNode(node) }
  cancel(id: string): DagNode | undefined {
    const target = this.nodesById.get(id); if (!target) return undefined
    const dependents = new Map<string, string[]>()
    for (const n of this.nodesById.values()) for (const d of n.dependsOn) {
      const list = dependents.get(d) ?? []; list.push(n.id); dependents.set(d, list)
    }
    const queue = [id], seen = new Set<string>()
    for (let i = 0; i < queue.length; i++) {
      const current = queue[i]; if (current === undefined || seen.has(current)) continue
      seen.add(current)
      const node = this.nodesById.get(current)
      if (node && node.status !== "completed") node.status = "cancelled"
      for (const dep of dependents.get(current) ?? []) queue.push(dep)
    }
    return cloneNode(target)
  }
  runNext(maxConcurrent = 1): DagNode[] {
    const running = [...this.nodesById.values()].filter((n) => n.status === "running").length
    const slots = Math.trunc(maxConcurrent) - running
    if (slots <= 0) return []
    const promoted = this.readyNodes().slice(0, slots)
    for (const n of promoted) { const internal = this.nodesById.get(n.id); if (internal) internal.status = "running" }
    return promoted.map((n) => ({ ...cloneNode(n), status: "running" as DagNodeStatus }))
  }
  snapshot(): DagSnapshot {
    const nodes = [...this.nodesById.values()].map(cloneNode)
    const counts: Record<DagNodeStatus, number> = { pending: 0, running: 0, completed: 0, failed: 0, cancelled: 0 }
    for (const n of nodes) counts[n.status] += 1
    return { nodes, counts }
  }
}

function definitionNodes(args: Record<string, unknown>): DagNodeInput[] {
  if (Array.isArray(args["definition"])) return nodeInputs(args["definition"])
  if (isRecord(args["definition"])) return nodeInputs(args["definition"]["nodes"])
  return nodeInputs(args["nodes"])
}
interface DriveResult { promoted: string[]; executed: SessionRunOutcome[]; execution: "session-runner" | "pending" }
export function createWorkflowDagFeature(deps: WorkflowDagFeatureDeps = {}): MicroFeature {
  return defineFeature({
    name: "workflow-dag", apiVersion: 1, provides: ["dag-engine"], claims: { tools: ["workflow"], commands: ["/dag"] },
    init(ctx: FeatureContext) {
      const existing = ctx.services?.get("workflow-dag:workflows")
      const workflows: Map<string, DagEngine> = existing instanceof Map ? existing : new Map<string, DagEngine>()
      ctx.services?.set("workflow-dag:workflows", workflows); ctx.services?.set("dag-engine", workflows)
      if (resolveSessionRunner(ctx.services?.get("session-runner")) === undefined) {
        ctx.services?.set("session-runner", deps.runSession ?? buildDefaultSessionRunner({
          client: ctx.client,
          injector: ctx.injector,
          log: ctx.log,
          services: ctx.services,
          sleep: deps.sleep,
          now: deps.now,
          pollIntervalMs: deps.pollIntervalMs,
          maxPolls: deps.maxPolls,
          sessionTitlePrefix: deps.sessionTitlePrefix,
        }))
      }
      let seq = 0
      const definitionOf = (e: DagEngine) => ({ nodes: e.snapshot().nodes.map((n) => ({ id: n.id, label: n.label, dependsOn: [...n.dependsOn], ...(n.prompt ? { prompt: n.prompt } : {}) })) })
      const result = (workflowId: string, e: DagEngine, extra: Record<string, unknown> = {}): Record<string, unknown> => ({ workflowId, fingerprint: fingerprint(definitionOf(e)), ...extra, snapshot: e.snapshot() })
      const persist = async (workflowId: string, e: DagEngine): Promise<void> => {
        workflows.set(workflowId, e); ctx.services?.set(`workflow-dag:${workflowId}`, e)
        await ctx.storage?.set(`workflow-dag/${workflowId}`, JSON.stringify(e.snapshot()))
      }
      const load = async (workflowId: string): Promise<DagEngine | undefined> => {
        const cached = ctx.services?.get(`workflow-dag:${workflowId}`)
        if (cached instanceof DagEngine) { workflows.set(workflowId, cached); return cached }
        const inMemory = workflows.get(workflowId)
        if (inMemory) return inMemory
        const raw = await ctx.storage?.get(`workflow-dag/${workflowId}`)
        if (raw === undefined || raw === null) return undefined
        let parsed: unknown = raw
        if (typeof raw === "string") { try { parsed = JSON.parse(raw) as unknown } catch { return undefined } }
        const restored = DagEngine.fromSnapshot(parsed)
        if (restored) { workflows.set(workflowId, restored); ctx.services?.set(`workflow-dag:${workflowId}`, restored) }
        return restored
      }
      const runnerOf = (): RunnerFn | undefined => resolveSessionRunner(ctx.services?.get("session-runner"))
      const drive = async (workflowId: string, engine: DagEngine, args: Record<string, unknown>, toolCtx?: { sessionID?: string }): Promise<DriveResult> => {
        const runner = runnerOf()
        if (!runner) return { promoted: [], executed: [], execution: "pending" }
        const promotedAll: string[] = []
        const executed: SessionRunOutcome[] = []
        const cap = num(args["maxConcurrent"], 1)
        const context = str(args["prompt"])
        for (let guard = 0; guard <= engine.snapshot().nodes.length; guard++) {
          const promoted = engine.runNext(cap)
          if (promoted.length === 0) break
          for (const n of promoted) promotedAll.push(n.id)
          await persist(workflowId, engine)
          const outcomes = await Promise.all(promoted.map(async (n): Promise<SessionRunOutcome> => {
            const node = engine.getNode(n.id) ?? n
            const request: SessionRunRequest = { workflowId, nodeId: n.id, label: node.label, prompt: node.prompt ?? node.label, dependsOn: [...node.dependsOn], attempt: node.attempts, ...(toolCtx?.sessionID ? { sessionID: toolCtx.sessionID } : {}), ...(context ? { context } : {}) }
            try { return interpretRunResult(n.id, await runner(request)) }
            catch (err) { return { nodeId: n.id, status: "failed", error: err instanceof Error ? err.message : String(err) } }
          }))
          for (const outcome of outcomes) {
            if (outcome.status === "completed") engine.complete(outcome.nodeId)
            else if (outcome.status === "failed") engine.fail(outcome.nodeId)
            else if (outcome.status === "cancelled") engine.cancel(outcome.nodeId)
            executed.push(outcome)
          }
          await persist(workflowId, engine)
        }
        return { promoted: promotedAll, executed, execution: "session-runner" }
      }
      const nodeIdOf = (args: Record<string, unknown>): string | undefined => str(args["nodeId"]) ?? str(args["node_id"])
      const execute = async (args: Record<string, unknown>, toolCtx?: { sessionID?: string }): Promise<unknown> => {
        const action = str(args["action"]) ?? ""
        const userOnly = action === "send" || action === "amend" || action === "guide" || action === "cancel_node" || (action === "cancel" && nodeIdOf(args) !== undefined)
        if (userOnly && args["__userConfirmed"] !== true) return { error: "user-only operation refused" }
        if (action === "list") return { workflows: [...workflows.entries()].map(([workflowId, e]) => ({ workflowId, fingerprint: fingerprint(definitionOf(e)), counts: e.snapshot().counts, snapshot: e.snapshot() })) }
        const workflowId = str(args["workflowId"]) ?? str(args["runId"]) ?? str(args["key"]) ?? str(args["id"]) ?? (action === "start" ? `workflow-${++seq}` : toolCtx?.sessionID)
        if (!workflowId) return { error: "workflowId is required" }
        const missing = (): Record<string, unknown> => ({ error: "workflow not found", workflowId })
        if (action === "start") {
          const engine = new DagEngine(definitionNodes(args))
          const errors = engine.validate()
          if (errors.length > 0) return { error: "invalid_definition", workflowId, validation: errors, snapshot: engine.snapshot() }
          await persist(workflowId, engine)
          const driven = await drive(workflowId, engine, args, toolCtx)
          return result(workflowId, engine, { promoted: driven.promoted, executed: driven.executed, execution: driven.execution })
        }
        if (action === "attach") {
          const engine = await load(workflowId); if (!engine) return missing()
          const driven = await drive(workflowId, engine, args, toolCtx)
          await persist(workflowId, engine); return result(workflowId, engine, { promoted: driven.promoted, executed: driven.executed, execution: driven.execution })
        }
        if (action === "snapshot") { const engine = await load(workflowId); return engine ? result(workflowId, engine) : missing() }
        if (action === "wait") {
          const engine = await load(workflowId); if (!engine) return missing()
          const driven = await drive(workflowId, engine, args, toolCtx)
          const snap = engine.snapshot()
          const settled = snap.nodes.length > 0 && snap.nodes.every((n) => n.status !== "pending" && n.status !== "running")
          return result(workflowId, engine, { settled, ready: engine.readyNodes().map((n) => n.id), promoted: driven.promoted, executed: driven.executed, execution: driven.execution })
        }
        if (action === "cancel") {
          const engine = await load(workflowId); if (!engine) return missing()
          const nodeId = nodeIdOf(args)
          if (nodeId) engine.cancel(nodeId); else for (const n of engine.snapshot().nodes) if (n.status !== "completed") engine.cancel(n.id)
          await persist(workflowId, engine); return result(workflowId, engine)
        }
        if (action === "retry" || action === "cancel_node" || action === "send" || action === "guide") {
          const engine = await load(workflowId); if (!engine) return missing()
          const nodeId = nodeIdOf(args)
          if (!nodeId) return { error: "nodeId is required", workflowId }
          const node = engine.getNode(nodeId)
          if (!node) return { error: "node not found", workflowId, nodeId }
          if (action === "retry") {
            engine.retry(nodeId); await persist(workflowId, engine)
            const driven = await drive(workflowId, engine, args, toolCtx)
            await persist(workflowId, engine)
            return result(workflowId, engine, { node: engine.getNode(nodeId), promoted: driven.promoted, executed: driven.executed, execution: driven.execution })
          }
          if (action === "cancel_node") { engine.cancel(nodeId); await persist(workflowId, engine); return result(workflowId, engine, { node: engine.getNode(nodeId) }) }
          const message = str(args["message"]) ?? str(args["text"]) ?? str(args["guide"]) ?? str(args["note"]) ?? ""
          let mode: "revive" | "steer" | "guidance" = "guidance"
          let delivered = false
          let driven: DriveResult | undefined
          if (node.status === "failed" || node.status === "cancelled") { engine.retry(nodeId); mode = "revive" }
          else if (node.status === "running") {
            mode = "steer"
            const steer = resolveSteer(ctx.services?.get("session-runner"))
            if (steer && message.length > 0) {
              try { await steer({ workflowId, nodeId, message, ...(toolCtx?.sessionID ? { sessionID: toolCtx.sessionID } : {}) }); delivered = true }
              catch (err) { return { error: "steer delivery failed", workflowId, nodeId, detail: err instanceof Error ? err.message : String(err) } }
            }
          }
          await persist(workflowId, engine)
          if (mode === "revive") {
            driven = await drive(workflowId, engine, args, toolCtx)
            delivered = driven.executed.some((o) => o.nodeId === nodeId)
            await persist(workflowId, engine)
          }
          return result(workflowId, engine, { nodeId, mode, accepted: true, delivered, message, node: engine.getNode(nodeId), ...(driven ?? {}) })
        }
        if (action === "amend") {
          const engine = await load(workflowId); if (!engine) return missing()
          const raw = args["addNodes"] ?? args["nodes"] ?? (Array.isArray(args["definition"]) ? args["definition"] : isRecord(args["definition"]) ? args["definition"]["nodes"] : undefined)
          const additions = nodeInputs(raw), edges: Array<{ id: string; dependsOn: string[] }> = []
          if (Array.isArray(args["edges"])) for (const item of args["edges"]) {
            if (!isRecord(item)) continue
            const id = str(item["id"]) ?? str(item["nodeId"]); if (id) edges.push({ id, dependsOn: strList(item["dependsOn"] ?? item["deps"]) })
          }
          const edgeNode = nodeIdOf(args); if (edgeNode) edges.push({ id: edgeNode, dependsOn: strList(args["dependsOn"]) })
          for (const add of additions) {
            const cur = engine.getNode(add.id)
            if (cur && (cur.status === "running" || cur.status === "completed") && add.dependsOn && !sameSet(cur.dependsOn, add.dependsOn)) return { error: "amend_running_node", workflowId, nodeId: add.id } }
          for (const edge of edges) {
            const cur = engine.getNode(edge.id)
            if (!cur && !additions.some((a) => a.id === edge.id)) return { error: "node not found", workflowId, nodeId: edge.id }
            if (cur && (cur.status === "running" || cur.status === "completed") && !sameSet(cur.dependsOn, edge.dependsOn)) return { error: "amend_running_node", workflowId, nodeId: edge.id } }
          const graph = new Map<string, readonly string[]>(engine.snapshot().nodes.map((n) => [n.id, n.dependsOn] as const))
          for (const add of additions) graph.set(add.id, add.dependsOn ?? graph.get(add.id) ?? [])
          for (const edge of edges) graph.set(edge.id, edge.dependsOn)
          const errors = graphErrors(graph)
          if (errors.length > 0) return { error: "invalid_definition", workflowId, validation: errors }
          for (const add of additions) { const cur = engine.getNode(add.id); if (!cur) engine.addNode(add); else if (add.dependsOn) engine.setEdge(add.id, add.dependsOn) }
          for (const edge of edges) engine.setEdge(edge.id, edge.dependsOn)
          await persist(workflowId, engine); return result(workflowId, engine, { amended: true })
        }
        return { error: `unknown action: ${action || "(missing)"}` }
      }
      return {
        tools: { workflow: {
          description: "Dependency-frontier DAG workflow tool. Actions: start|attach|snapshot|wait|cancel|list|retry|send|amend (guide aliases send, cancel_node cancels one node). A node is admitted only when every dependsOn node has completed and a concurrency slot is free. Execution runs through the 'session-runner' service: an externally registered session-runner takes precedence, then a runSession dep, then this feature's default runner, which prefers the orchestration 'task-ledger' service (creates one ledger task per node carrying the node prompt and polls the task to a terminal status; the create call itself is the prompt delivery, so the prompt gate is not also used) and falls back to creating a child session directly (prompt delivered through the prompt gate, completion polled from session messages). If no transport can create a child execution, the node fails with an explicit reason instead of staying pending. Cyclic or missing-dependency definitions are refused as invalid_definition. send/amend/guide/cancel_node are USER-ONLY: they require args.__userConfirmed === true, otherwise {error:'user-only operation refused'} and nothing mutates.",
          args: { action: { type: "string" }, workflowId: { type: "string" }, nodeId: { type: "string" }, nodes: { type: "array" }, definition: { type: "object" }, maxConcurrent: { type: "number" }, message: { type: "string" }, __userConfirmed: { type: "boolean" } },
          execute,
        } },
        commands: { "/dag": { template: "Inspect DAG workflows with the workflow tool (action=snapshot or list). Nodes execute through the session-runner service (a default runner is registered when none is provided; it uses the task-ledger service when present, else direct child-session creation, and fails nodes explicitly when neither transport is available). Node send/guide, amendments and cancel_node are user-only." } },
      }
    },
  })
}
