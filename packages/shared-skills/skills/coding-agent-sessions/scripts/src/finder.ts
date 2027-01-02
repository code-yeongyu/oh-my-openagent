// The finder's list / search / get payloads over scanned sessions, ported from the Python finder's cli.py: the same
// filter, ordering, subagent rules, per-query groups and event reconstruction.
import { iterJsonl } from "./fsx.ts"
import { asMap, type Json, type JsonMap } from "./json.ts"
import {
  childCounts,
  type MatchReason,
  matchReasons,
  type SearchRow,
  type SessionRow,
  toRow,
  toSearchRow,
} from "./rows.ts"
import { parseStamp } from "./time.ts"
import { userText } from "./transcript.ts"
import type { Session } from "./types.ts"
import { isAgyDbPath, readAgyDb } from "./sources/agy-db.ts"
import type { OpError } from "./results.ts"

export type SessionFilter = {
  readonly startMs: number | undefined
  readonly endMs: number | undefined
  readonly cwd: string | undefined
  readonly model: string | undefined
}

/** Newest first by the `created_at` string, as the Python finder compared it; equal keys keep scan order. */
export function byCreatedDesc(sessions: readonly Session[]): readonly Session[] {
  return [...sessions].sort((left, right) => {
    const a = left.createdAt ?? ""
    const b = right.createdAt ?? ""
    return a === b ? 0 : a < b ? 1 : -1
  })
}

export function applyFilter(sessions: readonly Session[], filter: SessionFilter): readonly Session[] {
  const cwd = filter.cwd?.toLowerCase()
  const model = filter.model?.toLowerCase()
  return sessions.filter((item) => {
    const stamp = parseStamp(item.createdAt)
    if (filter.startMs !== undefined && stamp !== undefined && stamp < filter.startMs) return false
    if (filter.endMs !== undefined && stamp !== undefined && stamp >= filter.endMs) return false
    if (cwd !== undefined && !(item.cwd ?? "").toLowerCase().includes(cwd)) return false
    return model === undefined || (item.model ?? "").toLowerCase().includes(model)
  })
}

function mains(sessions: readonly Session[], includeSubagents: boolean): readonly Session[] {
  return includeSubagents ? sessions : sessions.filter((item) => item.parentId === null)
}

export type ListPayload = { readonly count: number; readonly results: readonly SessionRow[] }

export function listPayload(
  filtered: readonly Session[],
  all: readonly Session[],
  limit: number,
  includeSubagents: boolean,
): ListPayload {
  const counts = childCounts(all)
  const results = mains(filtered, includeSubagents)
    .slice(0, limit)
    .map((item) => toRow(item, counts))
  return { count: results.length, results }
}

export type QueryGroup = { readonly query: string; readonly count: number; readonly results: readonly SearchRow[] }
export type SearchPayload = {
  readonly count: number
  readonly queries: readonly QueryGroup[]
  readonly results: readonly SearchRow[]
}

type Match = { readonly item: Session; readonly reasons: readonly MatchReason[] }

export function searchPayload(
  filtered: readonly Session[],
  all: readonly Session[],
  queries: readonly string[],
  limit: number,
  includeSubagents: boolean,
): SearchPayload {
  const counts = childCounts(all)
  const candidates = mains(filtered, includeSubagents)
  const groups: QueryGroup[] = []
  const merged = new Map<string, Match>()
  for (const query of queries) {
    const matches: Match[] = []
    for (const item of candidates) {
      const reasons = matchReasons(item, query)
      if (reasons.length > 0) matches.push({ item, reasons })
    }
    const kept = matches.slice(0, limit)
    groups.push({
      query,
      count: kept.length,
      results: kept.map(({ item, reasons }) => toSearchRow(item, counts, reasons)),
    })
    for (const match of kept) {
      const key = `${match.item.platform}\u0000${match.item.id}`
      if (!merged.has(key)) merged.set(key, match)
    }
  }
  const results = [...merged.values()].slice(0, limit).map(({ item, reasons }) => toSearchRow(item, counts, reasons))
  return { count: results.length, queries: groups, results }
}

export type SessionDetail = {
  readonly session: SessionRow
  readonly prompts: { readonly first_user_message: string; readonly last_user_message: string }
  readonly events: readonly Json[]
  readonly subagents: readonly SessionRow[]
  readonly detail_hint: string
}
export type GetPayload = { readonly count: number; readonly results: readonly SessionDetail[] }

/** JSONL or agy DB events; other non-JSONL stores expose their prompt edges as synthetic user events. */
async function events(item: Session): Promise<readonly Json[] | OpError> {
  if (item.platform === "agy" && isAgyDbPath(item.path)) return readAgyDb(item.path)
  if (item.path.endsWith(".jsonl")) {
    const rows: Json[] = []
    for await (const row of iterJsonl(item.path)) rows.push(row)
    return rows
  }
  const synthetic: Json[] = []
  const message = (content: string): Json => ({ type: "message", message: { role: "user", content } })
  if (item.firstUserMessage !== "") synthetic.push(message(item.firstUserMessage))
  if (item.lastUserMessage !== "" && item.lastUserMessage !== item.firstUserMessage)
    synthetic.push(message(item.lastUserMessage))
  return synthetic
}

function filledMap(value: Json | undefined): JsonMap | undefined {
  const map = asMap(value)
  return map === undefined || Object.keys(map).length === 0 ? undefined : map
}

function promptEdges(item: Session, rows: readonly Json[]): { readonly first: string; readonly last: string } {
  let first = item.firstUserMessage
  let last = item.lastUserMessage === "" ? item.firstUserMessage : item.lastUserMessage
  for (const row of rows) {
    const event = asMap(row)
    if (event === undefined) continue
    const prompt = userText(event, filledMap(event["message"]) ?? filledMap(event["payload"]) ?? {})
    if (prompt === "") continue
    if (first === "") first = prompt
    last = prompt
  }
  return { first, last }
}

/** Sessions whose id equals or starts with one of `ids`, each with its events and its children oldest first. */
export async function getPayload(sessions: readonly Session[], ids: readonly string[]): Promise<GetPayload | OpError> {
  const counts = childCounts(sessions)
  const results: SessionDetail[] = []
  for (const item of sessions) {
    if (!ids.some((id) => item.id === id || item.id.startsWith(id))) continue
    const rows = await events(item)
    if ("kind" in rows) return rows
    const { first, last } = promptEdges(item, rows)
    const row = toRow({ ...item, firstUserMessage: first, lastUserMessage: last }, counts)
    const children = [...sessions]
      .filter((child) => child.platform === item.platform && child.parentId === item.id)
      .sort((left, right) =>
        (left.createdAt ?? "") < (right.createdAt ?? "")
          ? -1
          : (left.createdAt ?? "") > (right.createdAt ?? "")
            ? 1
            : 0,
      )
    results.push({
      session: row,
      prompts: { first_user_message: first, last_user_message: last },
      events: rows,
      subagents: children.map((child) => toRow(child, counts)),
      detail_hint: row.detail_hint,
    })
  }
  return { count: results.length, results }
}
