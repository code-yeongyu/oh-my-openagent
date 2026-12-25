import { appendFileSync, existsSync, mkdirSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from "node:fs"
import { basename, dirname, join } from "node:path"
import type { V1ToolDefinition } from "../kernel/host-types.ts"
import { defineFeature, type FeatureContext, type MicroFeature } from "../kernel/micro-feature.ts"

export type TeamMemberKind = "subagent_type" | "category"
export interface TeamMember { agent: string; kind: TeamMemberKind }
export interface TeamSpec { name: string; members: TeamMember[] }
export interface TeamTask { id: string; title: string; status: string; createdAt: number; description?: string; owner?: string }
export interface TeamMessage { to: string; body: string; at: number }
export interface TeamState { name: string; status: string; createdAt: number; updatedAt: number; tasks: TeamTask[]; messages: TeamMessage[] }
export interface TeamsConfig { enabled: boolean }
export const HARD_REJECTED_AGENTS: readonly string[] = ["oracle", "librarian", "explore", "multimodal-looker", "metis", "momus", "prometheus"]
export const ELIGIBLE_AGENTS: readonly string[] = ["sisyphus", "atlas", "sisyphus-junior"]
export const CONDITIONAL_AGENTS: readonly string[] = ["hephaestus"]
export const KNOWN_CATEGORIES: readonly string[] = ["deep", "quick", "ultrabrain", "artistry", "unspecified-low", "unspecified-high", "visual-engineering", "writing"]
export const TEAM_MEMBER_MAX = 8
const HARD_REJECTED = new Set<string>(HARD_REJECTED_AGENTS)
const ELIGIBLE = new Set<string>(ELIGIBLE_AGENTS)
const CONDITIONAL = new Set<string>(CONDITIONAL_AGENTS)
const KNOWN_CATEGORY_SET = new Set<string>(KNOWN_CATEGORIES)
const KINDS: TeamMemberKind[] = ["subagent_type", "category"]
const TASK_STATUS_ALIASES: Record<string, string> = {
  queued: "queued", pending: "pending", in_progress: "in_progress", running: "in_progress",
  blocked: "blocked", completed: "completed", complete: "completed", done: "completed", finished: "completed",
  failed: "failed", error: "failed", cancelled: "cancelled", canceled: "cancelled",
}
function isRecord(v: unknown): v is Record<string, unknown> { return typeof v === "object" && v !== null && !Array.isArray(v) }
function errMsg(e: unknown): string { return e instanceof Error ? e.message : String(e) }
function boolEnabled(v: unknown): boolean | undefined {
  if (typeof v === "boolean") return v
  if (!isRecord(v)) return undefined
  if (typeof v["enabled"] === "boolean") return v["enabled"]
  if (isRecord(v["team_mode"]) && typeof v["team_mode"]["enabled"] === "boolean") return v["team_mode"]["enabled"]
  if (isRecord(v["teams"]) && typeof v["teams"]["enabled"] === "boolean") return v["teams"]["enabled"]
  return undefined
}
function parseConfig(input: unknown): TeamsConfig {
  const enabled = boolEnabled(input)
  return { enabled: enabled ?? false }
}
function readEnabled(ctx: FeatureContext<TeamsConfig>): boolean {
  // An explicit boolean in the parsed config is authoritative; feature
  // options are only a fallback when config carries no boolean at all.
  const fromConfig = boolEnabled(ctx.config as unknown)
  if (fromConfig !== undefined) return fromConfig
  const opts = ctx.options as unknown
  const fromOptions = boolEnabled(opts)
  if (fromOptions !== undefined) return fromOptions
  if (isRecord(opts)) {
    for (const key of ["team_mode", "teams"]) {
      const v = boolEnabled(opts[key])
      if (v !== undefined) return v
    }
  }
  return false
}

// Pure validation: accepts a members array or a spec object with .members.
export function validateMembers(spec: unknown): TeamMember[] {
  const raw: unknown = Array.isArray(spec) ? spec : isRecord(spec) ? spec["members"] : undefined
  if (!Array.isArray(raw) || raw.length === 0) throw new Error("team spec must include a non-empty members array")
  if (raw.length > TEAM_MEMBER_MAX) throw new Error(`team must have at most ${TEAM_MEMBER_MAX} members (got ${raw.length})`)
  const seen = new Set<string>()
  return raw.map((entry) => {
    if (!isRecord(entry) || typeof entry["agent"] !== "string" || entry["agent"].trim() === "") {
      throw new Error("each team member must include a non-empty agent name")
    }
    const agent = entry["agent"].trim().toLowerCase()
    if (!/^[a-z0-9][a-z0-9_-]*$/.test(agent)) {
      throw new Error(`invalid team member agent name: ${entry["agent"]}`)
    }
    const kindRaw = entry["kind"]
    let kind: TeamMemberKind
    if (kindRaw === undefined) {
      kind = "subagent_type"
    } else if (typeof kindRaw === "string" && (KINDS as string[]).includes(kindRaw.trim().toLowerCase())) {
      kind = kindRaw.trim().toLowerCase() as TeamMemberKind
    } else {
      throw new Error(`member "${agent}" has invalid kind: ${String(kindRaw)} (expected subagent_type|category)`)
    }
    if (HARD_REJECTED.has(agent)) {
      throw new Error(`agent "${agent}" is hard-rejected as a team member; use task/delegate-task instead (eligible: sisyphus, atlas, sisyphus-junior)`)
    }
    if (seen.has(agent)) throw new Error(`duplicate team member: ${agent}`)
    seen.add(agent)
    if (kind === "subagent_type") {
      if (CONDITIONAL.has(agent)) {
        throw new Error(`agent "${agent}" is only conditionally eligible as a team member (it lacks teammate permission by default); use eligible agents instead (eligible: sisyphus, atlas, sisyphus-junior)`)
      }
      if (!ELIGIBLE.has(agent)) {
        throw new Error(`agent "${agent}" is not an eligible team member (eligible: sisyphus, atlas, sisyphus-junior; conditional: hephaestus; use task/delegate-task for other agents)`)
      }
    } else if (!KNOWN_CATEGORY_SET.has(agent) && !ELIGIBLE.has(agent)) {
      throw new Error(`category "${agent}" is not a known team member category (known categories: ${KNOWN_CATEGORIES.join(", ")}; eligible agents: sisyphus, atlas, sisyphus-junior)`)
    }
    return { agent, kind }
  })
}

export function validateTeamName(name: unknown): string {
  if (typeof name !== "string" || name.trim() === "") throw new Error("team spec must include a non-empty name")
  const trimmed = name.trim()
  if (!/^[A-Za-z0-9][A-Za-z0-9._-]*$/.test(trimmed) || trimmed.includes("..")) {
    throw new Error(`invalid team name: ${trimmed}`)
  }
  return trimmed
}

export function validateTeamSpec(spec: unknown): TeamSpec {
  if (!isRecord(spec)) throw new Error("team spec must include a non-empty name")
  return { name: validateTeamName(spec["name"]), members: validateMembers(spec) }
}

function teamsRoot(projectDir: string): string { return join(projectDir, ".omo", "teams") }
function teamDir(projectDir: string, name: string): string { return join(teamsRoot(projectDir), name) }
function readJson<T>(path: string): T | undefined { return existsSync(path) ? (JSON.parse(readFileSync(path, "utf8")) as T) : undefined }
function tryReadJson<T>(path: string): T | undefined {
  try { return readJson<T>(path) } catch { return undefined }
}
function writeJson(path: string, value: unknown): void {
  mkdirSync(dirname(path), { recursive: true }); writeFileSync(path, `${JSON.stringify(value, null, 2)}\n`, "utf8")
}
function asTask(v: unknown): TeamTask | undefined {
  if (!isRecord(v) || typeof v["id"] !== "string" || v["id"] === "" || typeof v["title"] !== "string" || v["title"] === "") return undefined
  const task: TeamTask = {
    id: v["id"], title: v["title"],
    status: typeof v["status"] === "string" && v["status"] !== "" ? v["status"] : "queued",
    createdAt: typeof v["createdAt"] === "number" ? v["createdAt"] : 0,
  }
  if (typeof v["description"] === "string" && v["description"] !== "") task.description = v["description"]
  if (typeof v["owner"] === "string" && v["owner"] !== "") task.owner = v["owner"]
  return task
}
function asMessage(v: unknown): TeamMessage | undefined {
  if (!isRecord(v) || typeof v["to"] !== "string" || typeof v["body"] !== "string") return undefined
  return { to: v["to"], body: v["body"], at: typeof v["at"] === "number" ? v["at"] : 0 }
}
function readTasklist(projectDir: string, name: string): TeamTask[] {
  const path = join(teamDir(projectDir, name), "tasklist.jsonl")
  if (!existsSync(path)) return []
  const byId = new Map<string, TeamTask>()
  for (const line of readFileSync(path, "utf8").split("\n")) {
    if (line.trim() === "") continue
    let parsed: unknown
    try { parsed = JSON.parse(line) as unknown } catch { continue }
    const task = asTask(parsed)
    if (task) byId.set(task.id, task)
  }
  return [...byId.values()]
}
function appendTask(projectDir: string, name: string, task: TeamTask): void {
  const path = join(teamDir(projectDir, name), "tasklist.jsonl")
  mkdirSync(dirname(path), { recursive: true })
  appendFileSync(path, `${JSON.stringify(task)}\n`, "utf8")
}
function readMailbox(projectDir: string, name: string): { messages: TeamMessage[]; maxSeq: number } {
  const dir = join(teamDir(projectDir, name), "mailbox")
  if (!existsSync(dir)) return { messages: [], maxSeq: 0 }
  const messages: TeamMessage[] = []
  let maxSeq = 0
  for (const file of readdirSync(dir).filter((f) => f.endsWith(".json")).sort()) {
    const m = /^(\d+)-/.exec(file)
    if (m) maxSeq = Math.max(maxSeq, Number(m[1]))
    const msg = tryReadJson<unknown>(join(dir, file))
    const parsed = asMessage(msg)
    if (parsed) messages.push(parsed)
  }
  return { messages, maxSeq }
}
// Effective state merges state.json with the durable append-only stores
// (tasklist.jsonl + mailbox/*.json), so a missing/corrupt state.json does
// not lose tasks or messages and sequence numbering never restarts.
function effectiveState(projectDir: string, name: string): TeamState | undefined {
  const parsed = tryReadJson<unknown>(join(teamDir(projectDir, name), "state.json"))
  const base: TeamState | undefined = isRecord(parsed) && typeof parsed["name"] === "string"
    ? {
        name: parsed["name"],
        status: typeof parsed["status"] === "string" ? parsed["status"] : "active",
        createdAt: typeof parsed["createdAt"] === "number" ? parsed["createdAt"] : 0,
        updatedAt: typeof parsed["updatedAt"] === "number" ? parsed["updatedAt"] : 0,
        tasks: Array.isArray(parsed["tasks"]) ? parsed["tasks"].map(asTask).filter((t): t is TeamTask => t !== undefined) : [],
        messages: Array.isArray(parsed["messages"]) ? parsed["messages"].map(asMessage).filter((m): m is TeamMessage => m !== undefined) : [],
      }
    : undefined
  const taskById = new Map<string, TeamTask>()
  for (const t of base?.tasks ?? []) taskById.set(t.id, t)
  for (const t of readTasklist(projectDir, name)) taskById.set(t.id, t)
  const tasks = [...taskById.values()]
  const { messages: mailboxMessages } = readMailbox(projectDir, name)
  const pool = [...(base?.messages ?? [])]
  const messages = [...pool]
  for (const msg of mailboxMessages) {
    const idx = pool.findIndex((m) => m.to === msg.to && m.body === msg.body && m.at === msg.at)
    if (idx >= 0) pool.splice(idx, 1)
    else messages.push(msg)
  }
  if (!base && tasks.length === 0 && messages.length === 0) return undefined
  const stamps = [base?.createdAt ?? 0, ...tasks.map((t) => t.createdAt), ...messages.map((m) => m.at)].filter((n) => n > 0)
  const now = Date.now()
  return {
    name,
    status: base?.status ?? "active",
    createdAt: base?.createdAt && base.createdAt > 0 ? base.createdAt : (stamps.length > 0 ? Math.min(...stamps) : now),
    updatedAt: base?.updatedAt ?? now,
    tasks,
    messages,
  }
}
function saveState(projectDir: string, state: TeamState): void { state.updatedAt = Date.now(); writeJson(join(teamDir(projectDir, state.name), "state.json"), state) }
function freshState(name: string): TeamState { const now = Date.now(); return { name, status: "active", createdAt: now, updatedAt: now, tasks: [], messages: [] } }
function teamExists(projectDir: string, name: string): boolean { return existsSync(join(teamDir(projectDir, name), "config.json")) }
function listTeamNames(projectDir: string): string[] {
  const root = teamsRoot(projectDir)
  if (!existsSync(root)) return []
  return readdirSync(root)
    .filter((n) => { try { return statSync(join(root, n)).isDirectory() && teamExists(projectDir, n) } catch { return false } })
    .sort()
}
function strArg(args: Record<string, unknown>, key: string): string { const v = args[key]; return typeof v === "string" ? v.trim() : "" }
function teamNameArg(args: Record<string, unknown>): string {
  return strArg(args, "name") || strArg(args, "teamName") || strArg(args, "team_name") || strArg(args, "team")
}
function taskIdArg(args: Record<string, unknown>): string {
  return strArg(args, "id") || strArg(args, "taskId") || strArg(args, "task_id")
}
function normalizeTaskStatus(raw: string): string {
  const key = raw.trim().toLowerCase().replace(/[\s-]+/g, "_")
  const status = TASK_STATUS_ALIASES[key]
  if (!status) throw new Error(`invalid task status: ${raw} (expected queued|pending|in_progress|blocked|completed|failed|cancelled)`)
  return status
}
function nextTaskId(tasks: TeamTask[]): string {
  let max = 0
  for (const t of tasks) {
    const m = /^task-(\d+)$/.exec(t.id)
    if (m) max = Math.max(max, Number(m[1]))
  }
  let seq = Math.max(max, tasks.length) + 1
  while (tasks.some((t) => t.id === `task-${seq}`)) seq += 1
  return `task-${seq}`
}
function validateRecipient(to: string): void {
  if (!to) throw new Error("team_send_message requires a non-empty to")
  if (to.includes("/") || to.includes("\\") || to.includes("..") || to.includes("\0")) {
    throw new Error(`invalid message recipient: ${to}`)
  }
}
function mailboxSlug(to: string): string {
  const slug = to.replace(/[^A-Za-z0-9._-]+/g, "-").replace(/^\.+/, "").replace(/\.+$/, "")
  return slug === "" ? "member" : slug
}
const DISABLED = { error: "team_mode disabled", disabled: true, notice: "Team mode is disabled. Enable team_mode.enabled=true in config to use team tools." }

export function createTeamsFeature(): MicroFeature<TeamsConfig> {
  return defineFeature<TeamsConfig>({
    name: "teams", apiVersion: 1, provides: ["teams"],
    claims: { tools: ["team_create", "team_list", "team_status", "team_delete", "team_send_message", "team_task_create", "team_task_list", "team_task_get", "team_task_update"] },
    configSchema: { parse: parseConfig },
    async init(ctx) {
      const projectDir = ctx.paths.projectDir || ctx.location.directory || ctx.location.worktree
      const guard = <T>(fn: () => T): T | { error: string; disabled?: boolean; notice?: string } => {
        if (!readEnabled(ctx)) return { ...DISABLED }
        try { return fn() } catch (e) { return { error: errMsg(e) } }
      }
      const requireTeam = (rawName: string): TeamSpec => {
        const name = validateTeamName(rawName)
        const spec = readJson<TeamSpec>(join(teamDir(projectDir, name), "config.json"))
        if (!spec) throw new Error(`team not found: ${name}`)
        return { name, members: Array.isArray(spec.members) ? spec.members : [] }
      }
      const obj = { type: "object", properties: {} } as Record<string, unknown>
      const gatedDesc = "Tools are disabled unless team_mode.enabled=true; when disabled they return a disabled notice instead of acting."
      const tools: Record<string, V1ToolDefinition> = {
        team_create: {
          description: `Create a team persisted under .omo/teams/<name>/ (config.json, state.json, tasklist.jsonl, mailbox/). ${gatedDesc} Members are {agent,kind}; eligible subagent_type agents are sisyphus, atlas, sisyphus-junior; hephaestus is conditional (rejected by default), oracle/librarian/explore/multimodal-looker/metis/momus/prometheus are hard-rejected, and unknown agents or categories are rejected at validation.`,
          args: { ...obj, properties: { name: { type: "string" }, members: { type: "array" } }, required: ["name", "members"] },
          execute: async (args) => guard(() => {
            const spec = validateTeamSpec({ name: strArg(args, "name"), members: args["members"] })
            if (teamExists(projectDir, spec.name)) throw new Error(`team already exists: ${spec.name}`)
            const dir = teamDir(projectDir, spec.name)
            mkdirSync(join(dir, "mailbox"), { recursive: true })
            const now = Date.now()
            writeJson(join(dir, "config.json"), spec)
            writeFileSync(join(dir, "tasklist.jsonl"), "", "utf8")
            const state: TeamState = { name: spec.name, status: "active", createdAt: now, updatedAt: now, tasks: [], messages: [] }
            writeJson(join(dir, "state.json"), state)
            return { name: spec.name, members: spec.members, status: state.status, createdAt: now }
          }),
        },
        team_list: {
          description: `List teams under .omo/teams/. ${gatedDesc}`, args: obj,
          execute: async () => guard(() => ({
            teams: listTeamNames(projectDir).map((name) => {
              const spec = readJson<TeamSpec>(join(teamDir(projectDir, name), "config.json"))
              const state = effectiveState(projectDir, name)
              return { name, members: spec?.members ?? [], status: state?.status ?? "unknown" }
            }),
          })),
        },
        team_status: {
          description: `Show a team's persisted state (state.json merged with tasklist.jsonl and mailbox/). ${gatedDesc}`,
          args: { ...obj, properties: { name: { type: "string" } }, required: ["name"] },
          execute: async (args) => guard(() => {
            const spec = requireTeam(teamNameArg(args))
            const state = effectiveState(projectDir, spec.name)
            return { name: spec.name, members: spec.members, status: state?.status ?? "unknown", tasks: state?.tasks ?? [], messages: state?.messages ?? [] }
          }),
        },
        team_delete: {
          description: `Delete a team's .omo/teams/<name>/ directory. ${gatedDesc}`,
          args: { ...obj, properties: { name: { type: "string" } }, required: ["name"] },
          execute: async (args) => guard(() => {
            const spec = requireTeam(teamNameArg(args))
            rmSync(teamDir(projectDir, spec.name), { recursive: true, force: true })
            return { deleted: true, name: spec.name }
          }),
        },
        team_send_message: {
          description: `Append a message to a team's mailbox/ as a persisted <seq>-<recipient>.json file and to state. ${gatedDesc}`,
          args: { ...obj, properties: { name: { type: "string" }, to: { type: "string" }, body: { type: "string" } }, required: ["name", "to", "body"] },
          execute: async (args) => guard(() => {
            const to = strArg(args, "to") || strArg(args, "recipient")
            const body = strArg(args, "body")
            validateRecipient(to)
            if (!body) throw new Error("team_send_message requires a non-empty body")
            const spec = requireTeam(teamNameArg(args))
            const state = effectiveState(projectDir, spec.name) ?? freshState(spec.name)
            const msg: TeamMessage = { to, body, at: Date.now() }
            let seq = Math.max(state.messages.length, readMailbox(projectDir, spec.name).maxSeq) + 1
            let file = join(teamDir(projectDir, spec.name), "mailbox", `${String(seq).padStart(6, "0")}-${mailboxSlug(to)}.json`)
            while (existsSync(file)) {
              seq += 1
              file = join(teamDir(projectDir, spec.name), "mailbox", `${String(seq).padStart(6, "0")}-${mailboxSlug(to)}.json`)
            }
            writeJson(file, msg)
            state.messages.push(msg); saveState(projectDir, state)
            return { name: spec.name, to, body, at: msg.at, delivered: true, mailboxFile: basename(file) }
          }),
        },
        team_task_create: {
          description: `Create a task persisted to a team's tasklist.jsonl and state.json. ${gatedDesc}`,
          args: { ...obj, properties: { name: { type: "string" }, title: { type: "string" }, description: { type: "string" }, owner: { type: "string" } }, required: ["name", "title"] },
          execute: async (args) => guard(() => {
            const title = strArg(args, "title") || strArg(args, "subject")
            if (!title) throw new Error("team_task_create requires a non-empty title")
            const spec = requireTeam(teamNameArg(args))
            const state = effectiveState(projectDir, spec.name) ?? freshState(spec.name)
            const description = strArg(args, "description")
            const owner = strArg(args, "owner") || strArg(args, "assignee") || strArg(args, "agent")
            const task: TeamTask = {
              id: nextTaskId(state.tasks), title, status: "queued", createdAt: Date.now(),
              ...(description !== "" ? { description } : {}),
              ...(owner !== "" ? { owner } : {}),
            }
            appendTask(projectDir, spec.name, task)
            state.tasks.push(task); saveState(projectDir, state)
            return { name: spec.name, ...task }
          }),
        },
        team_task_list: {
          description: `List a team's tasks from its persisted tasklist.jsonl/state. ${gatedDesc}`,
          args: { ...obj, properties: { name: { type: "string" } }, required: ["name"] },
          execute: async (args) => guard(() => {
            const spec = requireTeam(teamNameArg(args))
            const state = effectiveState(projectDir, spec.name)
            return { name: spec.name, tasks: state?.tasks ?? [] }
          }),
        },
        team_task_get: {
          description: `Get one persisted team task by id (id/taskId/task_id). ${gatedDesc}`,
          args: { ...obj, properties: { name: { type: "string" }, id: { type: "string" }, taskId: { type: "string" } }, required: ["name"] },
          execute: async (args) => guard(() => {
            const id = taskIdArg(args)
            if (!id) throw new Error("team_task_get requires a non-empty id")
            const spec = requireTeam(teamNameArg(args))
            const state = effectiveState(projectDir, spec.name)
            const task = state?.tasks.find((t) => t.id === id)
            if (!task) throw new Error(`team task not found: ${id}`)
            return { name: spec.name, ...task }
          }),
        },
        team_task_update: {
          description: `Update a persisted team task (status and/or title) in tasklist.jsonl and state.json. ${gatedDesc}`,
          args: { ...obj, properties: { name: { type: "string" }, id: { type: "string" }, taskId: { type: "string" }, status: { type: "string" }, title: { type: "string" } }, required: ["name"] },
          execute: async (args) => guard(() => {
            const id = taskIdArg(args)
            if (!id) throw new Error("team_task_update requires a non-empty id")
            const statusRaw = strArg(args, "status")
            const title = strArg(args, "title") || strArg(args, "subject")
            if (!statusRaw && !title) throw new Error("team_task_update requires a status or title to update")
            const status = statusRaw !== "" ? normalizeTaskStatus(statusRaw) : undefined
            const spec = requireTeam(teamNameArg(args))
            const state = effectiveState(projectDir, spec.name) ?? freshState(spec.name)
            const idx = state.tasks.findIndex((t) => t.id === id)
            if (idx < 0) throw new Error(`team task not found: ${id}`)
            const updated: TeamTask = { ...state.tasks[idx]!, ...(status !== undefined ? { status } : {}), ...(title !== "" ? { title } : {}) }
            appendTask(projectDir, spec.name, updated)
            state.tasks[idx] = updated; saveState(projectDir, state)
            return { name: spec.name, ...updated }
          }),
        },
      }
      return { tools }
    },
  })
}
export const teams = createTeamsFeature()
