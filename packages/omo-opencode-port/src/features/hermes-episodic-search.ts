// Hermes-parity reimplementation (Nous Research Hermes Agent, MIT).
// Source behavior: `hermes-agent` tools/session_search_tool.py (five
// arg-inferred modes, caps 2000/1500/8000/200/2000, lineage dedup with
// compression-hop flag, hidden sources kanban/subagent/tool, cron demotion,
// scan limit 300, exclude_session_ids cap 20, search-echo and compaction
// bookend filters, sender recall scope, cross-profile confinement),
// persistence/sqlite/conversation/_store/search.py (FTS5 MATCH sanitize with
// MAX_FTS5_QUERY_CHARS=2048, CJK <3 chars to LIKE, eligible CJK to trigram,
// Latin zero-hit trigram retry, tool/cron excluded from trigram to LIKE,
// corrupt FTS detach fail-open, ORDER BY rank / timestamp sorts,
// deferred-rebuild gap top-up, SUPERSEDED_ORIGINAL_SQL),
// persistence/conversation/search.py (SearchHit/SearchSort/SenderScope).
// W3 rows H292-H298 (Q01-Q07). No LLM call anywhere in this module.

import { defineFeature, type FeatureContext, type MicroFeature } from "../kernel/micro-feature.ts"
import {
  SearchIndexCorrupt,
  openHermesPersistenceReader,
  type HermesStateHandle,
  type ProfileScope,
  type SearchRow,
} from "./hermes-state-db.ts"
import { resolveHermesProfileHome } from "./hermes-profiles.ts"
import { redactTextForEgress } from "./hermes-memory-providers.ts"

export const MAX_FTS5_QUERY_CHARS = 2048
export const READ_MAX_CONTENT = 2000
export const SCROLL_TOOL_ROW_MAX = 1500
export const SCROLL_TEXT_MAX = 8000
export const TOOL_ARGS_PREVIEW = 200
export const ANCHOR_TOOL_ARGS_MAX = 2000
export const DISCOVER_SCAN_LIMIT = 300
export const EXCLUDE_SESSION_IDS_CAP = 20
export const HIDDEN_SESSION_SOURCES = ["kanban", "subagent", "tool"] as const
export const DEMOTED_SESSION_SOURCES = ["cron"] as const
export const COMPACTION_PREFIXES = ["[CONTEXT COMPACTION", "[CONTEXT SUMMARY]:"] as const

export const EPISODIC_PIPELINE = [
  "Episodic memory pipeline (binding summary, Q07):",
  "1. Transcripts persist verbatim every turn, before tool side effects (state-db appendTranscriptTurn).",
  "2. Durable MEMORY/USER writes occur only via the in-turn memory tool, the background-review fork, or external providers (sync_turn, on_session_end, on_pre_compress).",
  "3. Dedup is exact-entry only (load dedup, unchanged-add skip, unique-match patch).",
  "4. Recall is cold FTS5 over raw transcripts, never over extracted facts. No component extracts episodic memories into a curated store automatically.",
].join("\n")

export type SearchSort = "relevance" | "newest" | "oldest"

export interface SenderScope {
  source: string
  userId: string
  chatId: string
  includeDms?: boolean
}

export function senderScopeAdmits(
  scope: SenderScope,
  row: { source?: string | null; userId?: string | null; chatId?: string | null; chatType?: string | null },
): boolean {
  if (!scope.userId || !row.userId || row.userId !== scope.userId || row.source !== scope.source) return false
  return row.chatId === scope.chatId || (scope.includeDms === true && row.chatType === "dm")
}

export interface SearchContextRow {
  role: string
  content: string
}

export interface SearchHit {
  messageId: number | null
  sessionId: string | null
  role: string | null
  snippet: string | null
  timestamp: number | null
  toolName: string | null
  source: string | null
  model: string | null
  sessionStarted: number | null
  context: SearchContextRow[]
}

export type SessionSearchMode = "discovery" | "scroll" | "search-in-session" | "read" | "browse"

export interface SessionSearchArgs {
  query?: string
  sessionId?: string
  aroundMessageId?: number
  window?: number
  limit?: number
  offset?: number
  sort?: SearchSort
  roleFilter?: string[]
  detail?: "none" | "content"
  excludeSessionIds?: string[]
  head?: number
  tail?: number
}

export interface SessionSearchResult {
  ok: boolean
  mode: SessionSearchMode
  error?: string
  code?: string
  hits?: SearchHit[]
  results?: Array<Record<string, unknown>>
  messages?: Array<Record<string, unknown>>
  sessions?: Array<Record<string, unknown>>
  hidden?: { count: number; sessions: Array<{ sessionId: string; source: string | null }> }
  route?: string
}

export interface SessionSearchOptions {
  currentSessionId?: string | null
  senderScope?: SenderScope | null
  profile?: string
  dataDir?: string
  confined?: boolean
  currentHomeKey?: string
  defaultHomeKey?: string
  localInteractive?: boolean
  servesRoutedProfile?: boolean
}

// ---------------------------------------------------------------------------
// FTS5 sanitize and routing helpers (Q02)
// ---------------------------------------------------------------------------

const FTS_OPERATORS = new Set(["AND", "OR", "NOT"])
const FTS5_SPECIAL_RE = /[+{}():^@/#&|~[\]<>,;!?$='\\]/g
const QUOTED_PHRASE_RE = /"[^"]*"/g

export function sanitizeFts5Query(query: string): string {
  let text = (query ?? "").slice(0, MAX_FTS5_QUERY_CHARS)
  const held: string[] = []
  text = text.replace(QUOTED_PHRASE_RE, (match) => {
    held.push(match)
    return `\u0000Q${held.length - 1}\u0000`
  })
  text = text.replace(/"/g, " ")
  text = text.replace(FTS5_SPECIAL_RE, " ")
  if (text.includes("%") && !containsCjk(text)) text = text.replace(/%/g, " ")
  text = text.replace(/\*+/g, "*")
  text = text.replace(/(^|\s)\*/g, "$1")
  text = text.replace(/^(AND|OR|NOT)\b\s*/i, "").replace(/\s+(AND|OR|NOT)\s*$/i, "")
  text = text.replace(/\b(\w+(?:[._-]\w+)+)\b/g, '"$1"')
  held.forEach((quoted, i) => {
    text = text.replace(`\u0000Q${i}\u0000`, quoted)
  })
  return text.trim()
}

const CJK_RANGES: ReadonlyArray<readonly [number, number]> = [
  [0x4e00, 0x9fff],
  [0x3400, 0x4dbf],
  [0x20000, 0x2a6df],
  [0x3000, 0x303f],
  [0x3040, 0x309f],
  [0x30a0, 0x30ff],
  [0xac00, 0xd7af],
]

export function isCjkCodePoint(cp: number): boolean {
  return CJK_RANGES.some(([lo, hi]) => cp >= lo && cp <= hi)
}

export function containsCjk(text: string): boolean {
  for (const ch of text) {
    if (isCjkCodePoint(ch.codePointAt(0) ?? 0)) return true
  }
  return false
}

export function countCjk(text: string): number {
  let count = 0
  for (const ch of text) if (isCjkCodePoint(ch.codePointAt(0) ?? 0)) count += 1
  return count
}

function nonOperatorTokens(raw: string): string[] {
  return raw.split(/\s+/).filter((t) => t.length > 0 && !FTS_OPERATORS.has(t.toUpperCase()))
}

export function hasShortCjkToken(raw: string): boolean {
  return nonOperatorTokens(raw).some((token) => containsCjk(token) && countCjk(token) < 3)
}

export function trigramEligibleTokens(query: string): boolean {
  const tokens = nonOperatorTokens(query.replace(/"/g, " ").trim())
  return tokens.length > 0 && tokens.every((t) => t.length >= 3)
}

function quoteMatchTokens(query: string): string {
  return nonOperatorTokens(query)
    .map((token) => `"${token.replace(/"/g, '""')}"`)
    .join(" ")
}

function likeTerms(query: string): string[] {
  return nonOperatorTokens(query.replace(/"/g, " ").replace(/\*/g, " ")).filter((t) => t.trim().length > 0)
}

function orRelaxedQuery(sanitized: string): string | null {
  const units = sanitized.match(/"[^"]*"|\S+/g) ?? []
  const kept: string[] = []
  for (const unit of units) {
    const upper = unit.toUpperCase()
    if (upper === "OR" || upper === "NOT") return null
    if (upper !== "AND") kept.push(unit)
  }
  return kept.length >= 2 ? kept.join(" OR ") : null
}

// ---------------------------------------------------------------------------
// Shaping, caps, redaction (Q04)
// ---------------------------------------------------------------------------

function stripDataUse(text: string): string {
  const trimmed = text.trim()
  if (!trimmed.startsWith("{")) return text
  try {
    const parsed = JSON.parse(trimmed) as unknown
    if (parsed !== null && typeof parsed === "object" && !Array.isArray(parsed)) {
      const rec = parsed as Record<string, unknown>
      if ("data_use" in rec) {
        delete rec["data_use"]
        return JSON.stringify(rec)
      }
    }
  } catch {
    return text
  }
  return text
}

export function redactDerivedText(text: string | null | undefined): string {
  if (text === null || text === undefined) return ""
  return redactTextForEgress(stripDataUse(text))
}

function capText(text: string, cap: number): string {
  return text.length > cap ? text.slice(0, cap) : text
}

function slimToolCalls(raw: string | null, cap: number): string | null {
  if (raw === null) return null
  const text = redactDerivedText(raw)
  return text.length > cap ? `${text.slice(0, cap)}...` : text
}

function toolArgsPreview(toolCalls: string | null, isAnchor: boolean): string | null {
  return slimToolCalls(toolCalls, isAnchor ? ANCHOR_TOOL_ARGS_MAX : TOOL_ARGS_PREVIEW)
}

function isCompactionSummary(content: string | null | undefined): boolean {
  if (!content) return false
  const trimmed = content.trimStart()
  return COMPACTION_PREFIXES.some((prefix) => trimmed.startsWith(prefix))
}

function shapeMessageRow(
  row: SearchRow,
  opts: { maxContent: number; anchor?: boolean },
): Record<string, unknown> {
  const content = row.content === null ? null : capText(redactDerivedText(row.content), opts.maxContent)
  return {
    id: row.id,
    session_id: row.session_id,
    role: row.role,
    content,
    tool_name: row.tool_name,
    ...(row.tool_calls !== null ? { tool_calls_preview: toolArgsPreview(row.tool_calls, opts.anchor === true) } : {}),
    timestamp: row.timestamp,
  }
}

function rowToRecord(row: Record<string, unknown>): SearchRow {
  return {
    id: Number(row["id"] ?? 0),
    session_id: String(row["session_id"] ?? ""),
    role: String(row["role"] ?? ""),
    content: typeof row["content"] === "string" ? (row["content"] as string) : null,
    snippet: null,
    timestamp: Number(row["timestamp"] ?? 0),
    tool_name: typeof row["tool_name"] === "string" ? (row["tool_name"] as string) : null,
    tool_calls: typeof row["tool_calls"] === "string" ? (row["tool_calls"] as string) : null,
    source: typeof row["source"] === "string" ? (row["source"] as string) : null,
    model: typeof row["model"] === "string" ? (row["model"] as string) : null,
    session_started: typeof row["started_at"] === "number" ? (row["started_at"] as number) : null,
    rank: null,
  }
}

function toHit(handle: HermesStateHandle, row: SearchRow, includeContext = true): SearchHit {
  return {
    messageId: row.id,
    sessionId: row.session_id,
    role: row.role,
    snippet: row.snippet === null ? (row.content === null ? null : capText(redactDerivedText(row.content), 200)) : redactDerivedText(row.snippet),
    timestamp: row.timestamp,
    toolName: row.tool_name,
    source: row.source,
    model: row.model,
    sessionStarted: row.session_started,
    context: includeContext ? handle.messageContext(row.id) : [],
  }
}

// ---------------------------------------------------------------------------
// Cross-profile + sender scope (Q05)
// ---------------------------------------------------------------------------

export function crossProfileReadsConfined(opts: {
  servesRoutedProfile?: boolean
  localInteractive?: boolean
  currentHomeKey?: string
  defaultHomeKey?: string
}): boolean {
  if (opts.servesRoutedProfile !== true) return false
  if (opts.localInteractive === true) return false
  if (opts.currentHomeKey !== undefined && opts.defaultHomeKey !== undefined) {
    return opts.currentHomeKey !== opts.defaultHomeKey
  }
  return false
}

export function senderRecallScope(
  config: unknown,
  caller: { source?: string | null; chatId?: string | null; chatType?: string | null; userId?: string | null },
): SenderScope | null {
  const root = config !== null && typeof config === "object" && !Array.isArray(config) ? (config as Record<string, unknown>) : {}
  const group = root["group_sessions"]
  const groupRec = group !== null && typeof group === "object" && !Array.isArray(group) ? (group as Record<string, unknown>) : {}
  const scopeValue = typeof groupRec["recall_scope"] === "string" ? groupRec["recall_scope"].trim().toLowerCase() : "shared"
  if (scopeValue !== "sender") return null
  if (!caller.chatType || caller.chatType === "dm") return null
  const operatorsRaw = groupRec["recall_operators"]
  const operators = new Set(Array.isArray(operatorsRaw) ? operatorsRaw.filter((o): o is string => typeof o === "string") : [])
  const userId = caller.userId ?? ""
  const operator = userId !== "" && operators.has(`${caller.source ?? ""}:${userId}`)
  return { source: caller.source ?? "", userId, chatId: caller.chatId ?? "", includeDms: operator }
}

// ---------------------------------------------------------------------------
// Search execution (Q01/Q02/Q03/Q04)
// ---------------------------------------------------------------------------

interface RouteOutcome {
  rows: SearchRow[]
  route: string
}

function executeQuery(handle: HermesStateHandle, args: SessionSearchArgs, opts: SessionSearchOptions): RouteOutcome {
  const query = args.query ?? ""
  const limit = Math.max(1, Math.floor(args.limit ?? 20))
  const baseOpts = {
    limit: DISCOVER_SCAN_LIMIT,
    offset: Math.max(0, Math.floor(args.offset ?? 0)),
    order: args.sort ?? "relevance",
    roleFilter: args.roleFilter,
    senderScope: opts.senderScope ?? null,
    afterTs: null,
    beforeTs: null,
  }
  const sanitized = sanitizeFts5Query(query)
  if (sanitized === "") return { rows: [], route: "empty" }

  const gapTopUp = (rows: SearchRow[]): SearchRow[] => {
    const gap = handle.ftsRebuildGap()
    if (gap === null || gap.progress >= gap.highWater) return rows
    const present = new Set(rows.map((r) => r.id))
    const extra = handle.likeSearch(likeTerms(sanitized), {
      ...baseOpts,
      limit: DISCOVER_SCAN_LIMIT,
      idMin: gap.progress + 1,
      idMax: gap.highWater,
    })
    const merged = [...rows]
    for (const row of extra) {
      if (!present.has(row.id)) merged.push(row)
    }
    return merged
  }

  const likeRoute = (route: string): RouteOutcome => ({
    rows: gapTopUp(handle.likeSearch(likeTerms(sanitized), baseOpts)).slice(0, DISCOVER_SCAN_LIMIT),
    route,
  })

  const gapOnly = (): RouteOutcome | null => {
    const gap = handle.ftsRebuildGap()
    if (gap === null || gap.progress >= gap.highWater) return null
    const rows = handle.likeSearch(likeTerms(sanitized), {
      ...baseOpts,
      limit: DISCOVER_SCAN_LIMIT,
      idMin: gap.progress + 1,
      idMax: gap.highWater,
    })
    return rows.length > 0 ? { rows, route: "fts5_gap_like" } : null
  }

  const wantsToolRows = args.roleFilter !== undefined && args.roleFilter.length === 1 && args.roleFilter[0] === "tool"
  const ftsStale = handle.ftsStale() || !handle.ftsAvailable
  if (ftsStale) return likeRoute("like_scan_fts_stale")

  if (containsCjk(sanitized)) {
    if (hasShortCjkToken(sanitized) || wantsToolRows) return likeRoute("like_scan_cjk_short")
    try {
      const rows = handle.ftsSearch("messages_fts_trigram", quoteMatchTokens(sanitized), baseOpts)
      if (rows.length === 0) {
        const gap = gapOnly()
        if (gap !== null) return gap
      }
      return { rows: gapTopUp(rows), route: "trigram" }
    } catch (error) {
      if (error instanceof SearchIndexCorrupt) {
        handle.detachFtsIndexes()
        return likeRoute("like_scan_fts_detached")
      }
      throw error
    }
  }

  if (wantsToolRows) return likeRoute("like_scan_tool_role")

  try {
    const rows = handle.ftsSearch("messages_fts", sanitized, baseOpts)
    if (rows.length > 0) return { rows: gapTopUp(rows), route: "fts5" }
    // Latin zero-hit: trigram retry for >=3-char tokens, then OR relaxation.
    if (trigramEligibleTokens(sanitized)) {
      try {
        const tri = handle.ftsSearch("messages_fts_trigram", quoteMatchTokens(sanitized), baseOpts)
        if (tri.length > 0) return { rows: gapTopUp(tri), route: "trigram_retry" }
      } catch (error) {
        if (error instanceof SearchIndexCorrupt) {
          handle.detachFtsIndexes()
          return likeRoute("like_scan_fts_detached")
        }
        throw error
      }
    }
    const relaxed = orRelaxedQuery(sanitized)
    if (relaxed !== null) {
      const orRows = handle.ftsSearch("messages_fts", relaxed, baseOpts)
      if (orRows.length > 0) return { rows: gapTopUp(orRows), route: "fts5_or_relaxed" }
    }
    const gap = gapOnly()
    if (gap !== null) return gap
    return { rows: [], route: "fts5" }
  } catch (error) {
    if (error instanceof SearchIndexCorrupt) {
      handle.detachFtsIndexes()
      return likeRoute("like_scan_fts_detached")
    }
    throw error
  }
}

function normalizeExclude(args: SessionSearchArgs): string[] {
  const raw = args.excludeSessionIds ?? []
  return raw.filter((id) => typeof id === "string" && id !== "").slice(0, EXCLUDE_SESSION_IDS_CAP)
}

function bookendRows(handle: HermesStateHandle, sessionId: string): Array<Record<string, unknown>> {
  const rows = handle.listMessages(sessionId, { limit: 10000, view: "all" })
  const visible = rows.filter((r) => {
    const content = typeof r["content"] === "string" ? (r["content"] as string) : null
    if (isCompactionSummary(content)) return false
    const active = Number(r["active"] ?? 1)
    const compacted = Number(r["compacted"] ?? 0)
    return active === 1 || compacted === 1
  })
  const picked = [...visible.slice(0, 3), ...visible.slice(-3)]
  const seen = new Set<number>()
  const out: Array<Record<string, unknown>> = []
  for (const row of picked) {
    const id = Number(row["id"] ?? 0)
    if (seen.has(id)) continue
    seen.add(id)
    out.push(shapeMessageRow(rowToRecord(row), { maxContent: READ_MAX_CONTENT }))
  }
  return out
}

function discover(handle: HermesStateHandle, args: SessionSearchArgs, opts: SessionSearchOptions): SessionSearchResult {
  const limit = Math.max(1, Math.floor(args.limit ?? 10))
  const { rows, route } = executeQuery(handle, args, opts)
  const excludedRoots = new Set<string>()
  for (const id of normalizeExclude(args)) excludedRoots.add(handle.lineageRoot(id).root)

  const hiddenSessions = new Map<string, string | null>()
  let hiddenCount = 0
  const visible: SearchRow[] = []
  for (const row of rows) {
    if ((HIDDEN_SESSION_SOURCES as readonly string[]).includes(row.source ?? "")) {
      hiddenCount += 1
      if (!hiddenSessions.has(row.session_id)) hiddenSessions.set(row.session_id, row.source)
      continue
    }
    visible.push(row)
  }

  // Cron demotion: interactive hits first (stable), cron after.
  const interactive = visible.filter((r) => r.source !== "cron")
  const cron = visible.filter((r) => r.source === "cron")
  const ordered = [...interactive, ...cron]

  const seenRoots = new Set<string>()
  const hits: SearchHit[] = []
  const results: Array<Record<string, unknown>> = []
  for (const row of ordered) {
    const { root, hasCompressionHop } = handle.lineageRoot(row.session_id)
    if (excludedRoots.has(root) || excludedRoots.has(row.session_id)) continue
    if (seenRoots.has(root)) continue
    seenRoots.add(root)
    if (hits.length >= limit) break
    const hit = toHit(handle, row, args.detail === "content")
    hits.push(hit)
    results.push({
      lineage_root: root,
      has_compression_hop: hasCompressionHop,
      session_id: row.session_id,
      message_id: row.id,
      role: row.role,
      snippet: hit.snippet,
      timestamp: row.timestamp,
      source: row.source,
      model: row.model,
      ...(args.detail === "content" ? { bookends: bookendRows(handle, root) } : {}),
    })
  }

  // Title matches surface sessions whose title matches but whose body did not.
  const titleRows = handle.titleSearch((args.query ?? "").trim(), 5)
  for (const trow of titleRows) {
    const sid = String(trow["id"] ?? "")
    if (sid === "") continue
    const { root } = handle.lineageRoot(sid)
    if (seenRoots.has(root) || excludedRoots.has(root)) continue
    if ((HIDDEN_SESSION_SOURCES as readonly string[]).includes(String(trow["source"] ?? ""))) continue
    seenRoots.add(root)
    if (hits.length >= limit) break
    hits.push({
      messageId: null,
      sessionId: sid,
      role: null,
      snippet: trow["title"] !== undefined ? redactDerivedText(String(trow["title"])) : null,
      timestamp: numCell(trow["started_at"]),
      toolName: null,
      source: typeof trow["source"] === "string" ? (trow["source"] as string) : null,
      model: typeof trow["model"] === "string" ? (trow["model"] as string) : null,
      sessionStarted: numCell(trow["started_at"]),
      context: [],
    })
    results.push({ lineage_root: root, session_id: sid, title_match: true })
  }

  return {
    ok: true,
    mode: "discovery",
    route,
    hits,
    results,
    ...(hiddenCount > 0
      ? {
          hidden: {
            count: hiddenCount,
            sessions: [...hiddenSessions.entries()].map(([sessionId, source]) => ({ sessionId, source })),
          },
        }
      : {}),
  }
}

function numCell(value: unknown): number | null {
  return typeof value === "number" && Number.isFinite(value) ? value : null
}

function searchInSession(handle: HermesStateHandle, args: SessionSearchArgs, opts: SessionSearchOptions): SessionSearchResult {
  const sessionId = args.sessionId!
  const lineageIds = handle.lineageSessionIds(sessionId)
  const scopedArgs: SessionSearchArgs = { ...args, limit: Math.max(1, Math.floor(args.limit ?? 20)) }
  const { rows, route } = executeQuery(handle, { ...scopedArgs, sessionId: undefined }, { ...opts })
  // executeQuery has no session filter; filter here across the lineage set,
  // and fall back to a direct like scan inside the requested session when the
  // FTS route returned rows outside it.
  const inLineage = rows.filter((r) => lineageIds.includes(r.session_id))
  let finalRows = inLineage
  if (finalRows.length === 0) {
    finalRows = handle.likeSearch(likeTerms(sanitizeFts5Query(args.query ?? "")), {
      limit: DISCOVER_SCAN_LIMIT,
      sessionIds: lineageIds,
      roleFilter: args.roleFilter,
      senderScope: opts.senderScope ?? null,
      order: args.sort ?? "relevance",
    })
  }
  const hits = finalRows.slice(0, Math.max(1, Math.floor(args.limit ?? 20))).map((row) => toHit(handle, row, true))
  return { ok: true, mode: "search-in-session", route, hits, results: hits.map((h) => ({ ...h })) }
}

function readMode(handle: HermesStateHandle, args: SessionSearchArgs): SessionSearchResult {
  const sessionId = args.sessionId!
  const all = handle.listMessages(sessionId, { limit: 100000, view: "live" })
  const head = Math.max(0, Math.floor(args.head ?? 20))
  const tail = Math.max(0, Math.floor(args.tail ?? 10))
  let picked: Array<Record<string, unknown>>
  if (head + tail >= all.length || tail === 0) {
    picked = all.slice(0, Math.max(head, all.length === 0 ? 0 : head + tail))
    if (args.head === undefined && args.tail === undefined) picked = all
  } else {
    picked = [...all.slice(0, head), ...all.slice(all.length - tail)]
  }
  const messages = picked.map((row) => shapeMessageRow(rowToRecord(row), { maxContent: READ_MAX_CONTENT }))
  return { ok: true, mode: "read", messages }
}

function scrollMode(handle: HermesStateHandle, args: SessionSearchArgs): SessionSearchResult {
  const sessionId = args.sessionId!
  const around = Math.floor(args.aroundMessageId ?? 0)
  const windowSize = Math.max(1, Math.floor(args.window ?? 5))
  const all = handle.listMessages(sessionId, { limit: 100000, view: "live" })
  let anchorIndex = all.findIndex((r) => Number(r["id"] ?? 0) === around)
  if (anchorIndex === -1 && all.length > 0) {
    // Snap to nearest by (timestamp,id) ordering position of the anchor id.
    anchorIndex = all.reduce((best, row, i) => (Math.abs(Number(row["id"] ?? 0) - around) < Math.abs(Number(all[best]!["id"] ?? 0) - around) ? i : best), 0)
  }
  const start = Math.max(0, anchorIndex - windowSize)
  const end = Math.min(all.length, anchorIndex + windowSize + 1)
  const slice = anchorIndex === -1 ? [] : all.slice(start, end)
  const messages = slice.map((row) => {
    const shaped = rowToRecord(row)
    const isAnchor = shaped.id === around
    const cap = shaped.role === "tool" ? SCROLL_TOOL_ROW_MAX : SCROLL_TEXT_MAX
    const message = shapeMessageRow(shaped, { maxContent: cap, anchor: isAnchor })
    if (isAnchor) message["is_anchor"] = true
    return message
  })
  return { ok: true, mode: "scroll", messages }
}

function browseMode(handle: HermesStateHandle, args: SessionSearchArgs, opts: SessionSearchOptions): SessionSearchResult {
  const limit = Math.max(1, Math.floor(args.limit ?? 10))
  const currentRoot = opts.currentSessionId ? handle.lineageRoot(opts.currentSessionId) : null
  const sessions = handle.listSessions({ limit: 500, excludeSources: [...HIDDEN_SESSION_SOURCES] })
  const out: Array<Record<string, unknown>> = []
  for (const row of sessions) {
    const sid = String(row["id"] ?? "")
    if (opts.currentSessionId !== null && opts.currentSessionId !== undefined && sid === opts.currentSessionId) continue
    if (currentRoot !== null && currentRoot.hasCompressionHop && sid === currentRoot.root) continue
    if (opts.senderScope) {
      const admitted = senderScopeAdmits(opts.senderScope, {
        source: typeof row["source"] === "string" ? (row["source"] as string) : null,
        userId: typeof row["user_id"] === "string" ? (row["user_id"] as string) : null,
        chatId: typeof row["chat_id"] === "string" ? (row["chat_id"] as string) : null,
        chatType: typeof row["chat_type"] === "string" ? (row["chat_type"] as string) : null,
      })
      if (!admitted) continue
    }
    const title = typeof row["title"] === "string" ? redactDerivedText(row["title"] as string) : null
    out.push({
      session_id: sid,
      source: typeof row["source"] === "string" ? row["source"] : null,
      model: typeof row["model"] === "string" ? row["model"] : null,
      title,
      started_at: numCell(row["started_at"]),
      message_count: Number(row["message_count"] ?? 0),
    })
    if (out.length >= limit) break
  }
  return { ok: true, mode: "browse", sessions: out }
}

export function inferSearchMode(args: SessionSearchArgs): SessionSearchMode {
  if (args.aroundMessageId !== undefined && args.aroundMessageId !== null && args.sessionId) return "scroll"
  if (args.sessionId && args.query && args.query.trim() !== "") return "search-in-session"
  if (args.sessionId) return "read"
  if (args.query && args.query.trim() !== "") return "discovery"
  return "browse"
}

function runSearch(handle: HermesStateHandle, args: SessionSearchArgs, opts: SessionSearchOptions): SessionSearchResult {
  const mode = inferSearchMode(args)
  switch (mode) {
    case "scroll":
      return scrollMode(handle, args)
    case "read":
      return readMode(handle, args)
    case "search-in-session":
      return searchInSession(handle, args, opts)
    case "browse":
      return browseMode(handle, args, opts)
    default:
      return discover(handle, args, opts)
  }
}

/**
 * session_search entry (Q01). Cross-profile reads resolve through
 * hermes-profiles confined read-only handles only (Q05); a confined streak
 * refuses with a typed result instead of opening the other profile.
 */
export function sessionSearch(handle: HermesStateHandle, args: SessionSearchArgs, opts: SessionSearchOptions = {}): SessionSearchResult {
  if (opts.profile !== undefined && opts.profile.trim() !== "") {
    const confined = crossProfileReadsConfined({
      servesRoutedProfile: opts.servesRoutedProfile,
      localInteractive: opts.localInteractive,
      currentHomeKey: opts.currentHomeKey,
      defaultHomeKey: opts.defaultHomeKey,
    }) || opts.confined === true
    const dataDir = opts.dataDir ?? ""
    const resolved = dataDir !== "" ? resolveHermesProfileHome(dataDir, opts.profile) : null
    const targetHome = resolved !== null && resolved.ok ? resolved.info.path : null
    const isOwn = targetHome !== null && opts.currentHomeKey !== undefined && targetHome === opts.currentHomeKey
    if (!isOwn && confined) {
      return {
        ok: false,
        mode: inferSearchMode(args),
        code: "cross_profile_confined",
        error: "this profile may only search its own sessions; reading another profile's sessions is limited to the default profile",
      }
    }
    if (targetHome === null || resolved === null || !resolved.ok) {
      return {
        ok: false,
        mode: inferSearchMode(args),
        code: "profile_not_found",
        error: resolved !== null && !resolved.ok ? resolved.error : `profile '${opts.profile}' could not be resolved`,
      }
    }
    if (!isOwn) {
      const scope: ProfileScope = { profileDir: targetHome, name: opts.profile, homeKey: targetHome }
      let reader: HermesStateHandle | null = null
      try {
        reader = openHermesPersistenceReader(scope)
        return runSearch(reader, args, opts)
      } catch (error) {
        return {
          ok: false,
          mode: inferSearchMode(args),
          code: "profile_unavailable",
          error: error instanceof Error ? error.message : String(error),
        }
      } finally {
        reader?.close()
      }
    }
  }
  return runSearch(handle, args, opts)
}

// ---------------------------------------------------------------------------
// Q06 backing contract: memory-session recall surface (gateway API is W8)
// ---------------------------------------------------------------------------

export class MemoryRecallRefused extends Error {
  readonly code: string
  constructor(code: string, message: string) {
    super(message)
    this.name = "MemoryRecallRefused"
    this.code = code
  }
}

export interface MemorySessionRecallRequest {
  query?: string
  sessionId?: string
  limit?: number
  senderScope?: SenderScope | null
}

export function memorySessionRecall(handle: HermesStateHandle, request: MemorySessionRecallRequest): SearchHit[] {
  if (request.sessionId !== undefined && (request.query === undefined || request.query.trim() === "")) {
    const result = readMode(handle, { sessionId: request.sessionId })
    return (result.messages ?? []).map((m) => ({
      messageId: typeof m["id"] === "number" ? (m["id"] as number) : null,
      sessionId: request.sessionId!,
      role: typeof m["role"] === "string" ? (m["role"] as string) : null,
      snippet: typeof m["content"] === "string" ? (m["content"] as string) : null,
      timestamp: typeof m["timestamp"] === "number" ? (m["timestamp"] as number) : null,
      toolName: typeof m["tool_name"] === "string" ? (m["tool_name"] as string) : null,
      source: null,
      model: null,
      sessionStarted: null,
      context: [],
    }))
  }
  if (request.query === undefined || request.query.trim() === "") {
    throw new MemoryRecallRefused("query_required", "memory-session recall requires a query or a sessionId")
  }
  const result = runSearch(handle, { query: request.query, sessionId: request.sessionId, limit: request.limit }, { senderScope: request.senderScope ?? null })
  if (!result.ok) throw new MemoryRecallRefused(result.code ?? "recall_refused", result.error ?? "recall refused")
  return result.hits ?? []
}

// ---------------------------------------------------------------------------
// MicroFeature
// ---------------------------------------------------------------------------

export interface HermesEpisodicSearchFeatureDeps {
  dataDir?: string
}

export function parseHermesEpisodicSearchConfig(input: unknown): Record<string, unknown> {
  if (input !== null && typeof input === "object" && !Array.isArray(input)) {
    return input as Record<string, unknown>
  }
  return {}
}

export function createHermesEpisodicSearchFeature(deps: HermesEpisodicSearchFeatureDeps = {}): MicroFeature<Record<string, unknown>> {
  return defineFeature<Record<string, unknown>>({
    name: "hermes-episodic-search",
    apiVersion: 1,
    provides: ["hermes-episodic-search"],
    configSchema: { parse: parseHermesEpisodicSearchConfig },
    init(ctx: FeatureContext<Record<string, unknown>>) {
      const service = {
        search: (handle: HermesStateHandle, args: SessionSearchArgs, opts: SessionSearchOptions = {}) =>
          sessionSearch(handle, args, { dataDir: deps.dataDir ?? ctx.paths?.dataDir, ...opts }),
        recall: (handle: HermesStateHandle, request: MemorySessionRecallRequest) => memorySessionRecall(handle, request),
        inferMode: inferSearchMode,
        sanitize: sanitizeFts5Query,
        pipeline: EPISODIC_PIPELINE,
      }
      ctx.services.set("hermes-episodic-search", service)
      ctx.log("hermes-episodic-search ready", {})
      return {}
    },
  })
}
