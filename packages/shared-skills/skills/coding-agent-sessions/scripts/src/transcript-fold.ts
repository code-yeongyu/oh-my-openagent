// Folds the rows of a JSONL transcript into one session summary, one row at a time. Each `||` here is a Python
// `or` of the original finder: an empty string falls through to the next value, and is kept when it is the last one.
import { asList, asMap, asText, type Json, type JsonMap, parseJson } from "./json.ts"

const USAGE_KEYS = ["totalTokens", "total_tokens", "input", "output", "cacheRead", "cacheWrite"] as const
const EMPTY: JsonMap = {}

/** Mutable on purpose: one accumulator per transcript, updated in place for every row. */
export type FoldState = {
  id: string
  cwd: string | undefined
  createdAt: string | undefined
  updatedAt: string | undefined
  provider: string | undefined
  model: string | undefined
  parentId: string | undefined
  agent: string | undefined
  firstUser: string
  lastUser: string
  usage: { [key: string]: Json }
}

export type SpawnInfo = { readonly parentId: string | undefined; readonly agent: string | undefined }

export function emptyFold(fallbackId: string): FoldState {
  return {
    id: fallbackId,
    cwd: undefined,
    createdAt: undefined,
    updatedAt: undefined,
    provider: undefined,
    model: undefined,
    parentId: undefined,
    agent: undefined,
    firstUser: "",
    lastUser: "",
    usage: {},
  }
}

export function filled(value: Json | undefined): string | undefined {
  const text = asText(value)
  return text === undefined || text === "" ? undefined : text
}

function filledMap(value: Json | undefined): JsonMap | undefined {
  const map = asMap(value)
  return map === undefined || Object.keys(map).length === 0 ? undefined : map
}

export function contentText(value: Json | undefined): string {
  if (typeof value === "string") return value
  const parts: string[] = []
  for (const item of asList(value) ?? []) {
    const map = asMap(item)
    if (map === undefined) continue
    const part = asText(map["text"]) || asText(map["content"]) || ""
    if (part !== "") parts.push(part)
  }
  return parts.join("\n")
}

export function userText(row: JsonMap, message: JsonMap): string {
  if (row["type"] === "user") {
    const own = contentText(row["content"])
    if (own !== "") return own
  }
  return message["role"] === "user" ? contentText(message["content"]) : ""
}

export function nickRole(nickname: string | undefined, role: string | undefined): string | undefined {
  if (nickname && role) return `${nickname} (${role})`
  return nickname || role
}

export function spawnInfo(source: Json | undefined): SpawnInfo {
  const data = asMap(typeof source === "string" ? parseJson(source) : source)
  const subagent = data?.["subagent"]
  if (typeof subagent === "string") return { parentId: undefined, agent: subagent }
  const spawn = asMap(asMap(subagent)?.["thread_spawn"])
  if (spawn === undefined) return { parentId: undefined, agent: undefined }
  return {
    parentId: asText(spawn["parent_thread_id"]),
    agent: nickRole(asText(spawn["agent_nickname"]), asText(spawn["agent_role"])),
  }
}

export function mergeUsage(target: { [key: string]: Json }, value: JsonMap | undefined): void {
  if (value === undefined) return
  for (const key of USAGE_KEYS) {
    const amount = value[key]
    if (amount !== undefined) target[key] = amount
  }
  const total = asMap(value["cost"])?.["total"]
  if (total !== undefined) target["cost_total"] = total
}

/** Applies one row to the state and returns the user prompt the row carries, or "" when it carries none. */
export function foldRow(state: FoldState, row: JsonMap): string {
  const kind = row["type"]
  const stamp = asText(row["timestamp"])
  state.id = asText(row["sessionId"]) || (kind === "session" ? asText(row["id"]) : undefined) || state.id
  state.cwd = state.cwd || asText(row["cwd"])
  state.createdAt = state.createdAt || stamp
  state.updatedAt = stamp || state.updatedAt
  state.provider = state.provider || asText(row["provider"])
  state.model = state.model || asText(row["modelId"]) || asText(row["model"])
  const payload = filledMap(row["payload"])
  if (kind === "session_meta" && payload !== undefined) {
    const spawn = spawnInfo(payload["source"])
    state.id = asText(payload["id"]) || state.id
    state.cwd = state.cwd || asText(payload["cwd"])
    state.provider = state.provider || asText(payload["model_provider"])
    state.parentId = state.parentId || spawn.parentId
    state.agent =
      state.agent || spawn.agent || nickRole(asText(payload["agent_nickname"]), asText(payload["agent_role"]))
  }
  const message = filledMap(row["message"]) ?? payload ?? EMPTY
  state.provider = state.provider || asText(message["provider"])
  state.model = state.model || asText(message["model"])
  const prompt = userText(row, message)
  if (prompt !== "") {
    state.firstUser = state.firstUser || prompt
    state.lastUser = prompt
  }
  mergeUsage(state.usage, filledMap(message["usage"]) ?? filledMap(row["usage"]))
  return prompt
}
