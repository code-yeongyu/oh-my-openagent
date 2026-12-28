// Agents that keep messages in one SQLite table keyed by session: Kilo CLI, Hermes, Goose and Crush, plus Zed's
// threads table of JSON documents. A store with another schema yields no sessions.
import { join } from "node:path"
import { existing, fileTime, recent, stem } from "../fsx.ts"
import { asMap, asText, type Json, type JsonMap, mapsOf, parseJson } from "../json.ts"
import { cellBytes, cellText, type SqlRow, utf8OrUndefined, withReadDb } from "../sqlite.ts"
import { unixMillis } from "../time.ts"
import { contentText, flatParallel } from "../transcript.ts"
import { type ScanContext, type Scanner, type Session, session } from "../types.ts"

function storePaths(ctx: ScanContext, defaults: readonly string[], fileName: string): readonly string[] {
  return recent(existing([...defaults, ...ctx.roots.map((root) => join(root, fileName))]))
}

export const scanKiloCli: Scanner = async (ctx) =>
  flatParallel(
    storePaths(ctx, [join(ctx.env.home, ".local", "share", "kilo", "kilo.db")], "kilo.db"),
    ctx.workers,
    (path) => messageTable(path, "kilo-cli", "message", "data"),
  )

export const scanHermes: Scanner = async (ctx) =>
  flatParallel(storePaths(ctx, [join(ctx.env.home, ".hermes", "state.db")], "state.db"), ctx.workers, (path) =>
    messageTable(path, "hermes", "messages", "data"),
  )

export const scanGoose: Scanner = async (ctx) => {
  const defaults = [
    join(ctx.env.home, ".local", "share", "goose", "sessions", "sessions.db"),
    join(ctx.env.home, "Library", "Application Support", "goose", "sessions", "sessions.db"),
  ]
  return flatParallel(storePaths(ctx, defaults, "sessions.db"), ctx.workers, (path) =>
    messageTable(path, "goose", "messages", "data"),
  )
}

export const scanCrush: Scanner = async (ctx) =>
  flatParallel(
    storePaths(ctx, [join(ctx.env.home, ".local", "share", "crush", "crush.db")], "crush.db"),
    ctx.workers,
    (path) => messageTable(path, "crush", "messages", "parts"),
  )

async function messageTable(
  path: string,
  platform: string,
  table: string,
  column: string,
): Promise<readonly Session[]> {
  const rows = withReadDb(path, (db) =>
    db.all(`select session_id, role, ${column} as data, created_at from ${table} order by created_at`),
  )
  return rows === undefined ? [] : groupRows(platform, path, rows)
}

function stampOf(row: SqlRow): string | null {
  const value = row["created_at"]
  if (typeof value === "number" && Number.isInteger(value)) return value > 10_000_000_000 ? unixMillis(value) : null
  if (typeof value === "bigint") return value > 10_000_000_000n ? unixMillis(Number(value)) : null
  return typeof value === "string" ? value : null
}

function messageJson(row: SqlRow): JsonMap {
  const role = cellText(row, "role")
  const text = cellText(row, "data")
  const raw = text === null ? undefined : asMap(parseJson(text))
  if (raw === undefined) return { role: role || "", content: text || "" }
  return "role" in raw ? raw : { ...raw, role: role || "" }
}

async function groupRows(platform: string, path: string, rows: readonly SqlRow[]): Promise<readonly Session[]> {
  const mtime = await fileTime(path)
  const grouped = new Map<string, JsonMap[]>()
  const stamps = new Map<string, string>()
  for (const row of rows) {
    const id = cellText(row, "session_id")
    if (id === null) continue
    const messages = grouped.get(id) ?? []
    messages.push(messageJson(row))
    grouped.set(id, messages)
    if (!stamps.has(id)) stamps.set(id, stampOf(row) || mtime || "")
  }
  const sessions: Session[] = []
  for (const [id, messages] of grouped) {
    const { first, last } = userEdges(messages)
    if (!first) continue
    sessions.push(
      session({
        platform,
        id,
        path,
        cwd: null,
        createdAt: stamps.get(id) || mtime,
        updatedAt: mtime,
        provider: firstField(messages, ["providerID", "provider_id", "provider"]),
        model: firstField(messages, ["modelID", "model_id", "model"]),
        firstUserMessage: first,
        usage: { message_count: messages.length },
        lastUserMessage: last,
      }),
    )
  }
  return sessions
}

function messageContent(message: JsonMap): string {
  for (const key of ["content", "parts", "text"] as const) {
    const value = message[key]
    const parsed = typeof value === "string" ? parseJson(value) : value
    const result = contentText(parsed) || (typeof value === "string" ? value : "")
    if (result) return result
  }
  return ""
}

function userEdges(messages: readonly JsonMap[]): { first: string; last: string } {
  let first = ""
  let last = ""
  for (const message of messages) {
    if (asText(message["role"]) !== "user") continue
    const prompt = messageContent(message)
    if (!prompt) continue
    first = first || prompt
    last = prompt
  }
  return { first, last }
}

function firstField(messages: readonly JsonMap[], keys: readonly string[]): string | null {
  for (const message of messages) {
    for (const key of keys) {
      const value = asText(message[key])
      if (value) return value
    }
  }
  return null
}

export const scanZed: Scanner = async (ctx) => {
  const defaults = [join(ctx.env.home, "Library", "Application Support", "Zed", "threads", "threads.db")]
  return flatParallel(storePaths(ctx, defaults, "threads.db"), ctx.workers, zedSessions)
}

async function zedSessions(path: string): Promise<readonly Session[]> {
  const rows = withReadDb(path, (db) => db.all("select id, data_type, data, updated_at from threads"))
  if (rows === undefined) return []
  const mtime = await fileTime(path)
  const sessions: Session[] = []
  for (const row of rows) {
    if (cellText(row, "data_type") !== "json") continue
    const decoded = utf8OrUndefined(cellBytes(row, "data"))
    const data = decoded === undefined ? undefined : asMap(parseJson(decoded))
    const messages = zedMessages(data)
    const { first, last } = userEdges(messages)
    if (!first) continue
    const updated = cellText(row, "updated_at") || mtime
    sessions.push(
      session({
        platform: "zed",
        id: cellText(row, "id") || stem(path),
        path,
        cwd: null,
        createdAt: updated,
        updatedAt: updated,
        provider: "zed.dev",
        model: asText(asMap(data?.["model"])?.["model"]) ?? null,
        firstUserMessage: first,
        usage: { message_count: messages.length },
        lastUserMessage: last,
      }),
    )
  }
  return sessions
}

function zedMessages(data: JsonMap | undefined): readonly JsonMap[] {
  for (const key of ["messages", "turns", "entries"] as const) {
    const value: Json | undefined = data?.[key]
    if (Array.isArray(value)) return mapsOf(value)
  }
  return []
}
