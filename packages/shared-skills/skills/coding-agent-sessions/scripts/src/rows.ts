// The JSON row of a session and the search match reasons, with Python's string semantics: previews and snippets are
// cut by code point, not by UTF-16 unit, so a row built here is identical to the one the Python finder printed.
import type { JsonMap } from "./json.ts"
import type { Session } from "./types.ts"

export type MatchReason = {
  readonly query: string
  readonly platform: string
  readonly field: string
  readonly snippet: string
}

export type SessionRow = {
  readonly platform: string
  readonly id: string
  readonly path: string
  readonly cwd: string | null
  readonly created_at: string | null
  readonly updated_at: string | null
  readonly provider: string | null
  readonly model: string | null
  readonly first_user_message: string
  readonly last_user_message: string
  readonly usage: JsonMap
  readonly parent_id: string | null
  readonly agent: string | null
  readonly links?: readonly JsonMap[]
  readonly subagent_count: number
  readonly detail_hint: string
}

export type SearchRow = SessionRow & { readonly match_reasons: readonly MatchReason[] }

export type ChildCounts = ReadonlyMap<string, number>

export function cut(value: string, length: number): string {
  const points = Array.from(value)
  return points.length <= length ? value : points.slice(0, length).join("")
}

function familyKey(platform: string, id: string): string {
  return `${platform}\u0000${id}`
}

export function childCounts(sessions: readonly Session[]): ChildCounts {
  const counts = new Map<string, number>()
  for (const item of sessions) {
    if (item.parentId === null) continue
    const key = familyKey(item.platform, item.parentId)
    counts.set(key, (counts.get(key) ?? 0) + 1)
  }
  return counts
}

export function detailHint(item: Session): string {
  return `bun scripts/cli.ts sessions get --session ${item.id} --source ${item.platform}`
}

export function toRow(item: Session, counts: ChildCounts): SessionRow {
  const links: readonly JsonMap[] | undefined = item.links?.map((link) => ({ ...link }))
  return {
    platform: item.platform,
    id: item.id,
    path: item.path,
    cwd: item.cwd,
    created_at: item.createdAt,
    updated_at: item.updatedAt,
    provider: item.provider,
    model: item.model,
    first_user_message: cut(item.firstUserMessage, 300),
    last_user_message: cut(item.lastUserMessage === "" ? item.firstUserMessage : item.lastUserMessage, 300),
    usage: item.usage,
    parent_id: item.parentId,
    agent: item.agent,
    ...(links === undefined ? {} : { links }),
    subagent_count: counts.get(familyKey(item.platform, item.id)) ?? 0,
    detail_hint: detailHint(item),
  }
}

function searchFields(item: Session): readonly (readonly [string, string])[] {
  return [
    ["platform", item.platform],
    ["id", item.id],
    ["path", item.path],
    ["cwd", item.cwd ?? ""],
    ["provider", item.provider ?? ""],
    ["model", item.model ?? ""],
    ["agent", item.agent ?? ""],
    ["first_user_message", item.firstUserMessage],
    ["last_user_message", item.lastUserMessage],
  ]
}

function pointIndexOf(haystack: readonly string[], needle: readonly string[]): number {
  if (needle.length === 0) return 0
  outer: for (let start = 0; start + needle.length <= haystack.length; start += 1) {
    for (let offset = 0; offset < needle.length; offset += 1) {
      if (haystack[start + offset] !== needle[offset]) continue outer
    }
    return start
  }
  return -1
}

/** Python `_snippet`: 60 code points of lead before the first hit in the lowercased text, 160 wide. */
export function snippet(value: string, needle: string): string {
  const points = Array.from(value)
  const start = Math.max(pointIndexOf(Array.from(value.toLowerCase()), Array.from(needle)) - 60, 0)
  return points.slice(start, Math.min(start + 160, points.length)).join("")
}

export function matchReasons(item: Session, query: string): readonly MatchReason[] {
  const needle = query.toLowerCase()
  const reasons: MatchReason[] = []
  for (const [field, value] of searchFields(item)) {
    if (value.toLowerCase().includes(needle))
      reasons.push({ query, platform: item.platform, field, snippet: snippet(value, needle) })
  }
  if (reasons.length > 0) return reasons
  const prompt = (item.userMessages ?? []).find((message) => message.toLowerCase().includes(needle))
  return prompt === undefined
    ? []
    : [{ query, platform: item.platform, field: "user_message", snippet: snippet(prompt, needle) }]
}

export function toSearchRow(item: Session, counts: ChildCounts, reasons: readonly MatchReason[]): SearchRow {
  return { ...toRow(item, counts), match_reasons: reasons }
}
