// Kodu (a tasks + messages database per VS Code profile) and Cursor CLI (one `store.db` of JSON blobs per chat).
import { existsSync } from "node:fs"
import { join } from "node:path"
import { fileTime, glob, parentName, recent } from "../fsx.ts"
import { asMap, type Json, parseJson } from "../json.ts"
import {
  cellBytes,
  cellInt,
  cellNumber,
  cellText,
  type ReadDb,
  type SqlRow,
  utf8OrUndefined,
  withReadDb,
} from "../sqlite.ts"
import { unixMillis } from "../time.ts"
import { flatParallel } from "../transcript.ts"
import { type Scanner, type Session, session } from "../types.ts"
import { contentOf, sourceRoots } from "./common.ts"
import { vscodeStorage } from "./json-stores.ts"

const KODU_EXTENSION = "kodu-ai.claude-dev-experimental"
const TASKS_SQL =
  "select id, name, dir_absolute_path, created_at, updated_at, tokens_in, tokens_out, cache_reads, cache_writes, cost from tasks"
const MESSAGES_SQL =
  "select role, content, model_id, started_at, finished_at, tokens_in, tokens_out, cache_reads, cache_writes, cost from messages where task_id = ? order by started_at"
const KODU_USAGE: readonly (readonly [string, string])[] = [
  ["tokens_in", "input"],
  ["tokens_out", "output"],
  ["cache_reads", "cacheRead"],
  ["cache_writes", "cacheWrite"],
  ["cost", "cost_total"],
]

export const scanKodu: Scanner = async (ctx) => {
  const roots = sourceRoots(vscodeStorage(ctx, KODU_EXTENSION), ctx.roots, [KODU_EXTENSION])
  const paths = roots.map((root) => join(root, "db", "Azad.db")).filter((path) => existsSync(path))
  return flatParallel(recent(paths), ctx.workers, koduDb)
}

async function koduDb(path: string): Promise<readonly Session[]> {
  const mtime = await fileTime(path)
  return withReadDb(path, (db) => db.all(TASKS_SQL).map((row) => koduSession(path, db, row, mtime))) ?? []
}

function koduSession(path: string, db: ReadDb, row: SqlRow, mtime: string | null): Session {
  const id = cellText(row, "id") || ""
  let first = ""
  let last = ""
  let model: string | null = null
  for (const message of db.all(MESSAGES_SQL, [id])) {
    model = model || cellText(message, "model_id")
    if (cellText(message, "role") !== "user") continue
    const prompt = contentOf(cellText(message, "content") ?? undefined)
    first = first || prompt
    last = prompt
  }
  const usage: { [key: string]: Json } = {}
  for (const [column, key] of KODU_USAGE) {
    const value = cellNumber(row, column)
    if (value !== null) usage[key] = value
  }
  return session({
    platform: "kodu",
    id,
    path,
    cwd: cellText(row, "dir_absolute_path"),
    createdAt: unixMillis(cellInt(row, "created_at") ?? undefined),
    updatedAt: unixMillis(cellInt(row, "updated_at") ?? undefined) || mtime,
    provider: null,
    model,
    firstUserMessage: first,
    usage,
    lastUserMessage: last,
  })
}

export const scanCursorCli: Scanner = async (ctx) => {
  const roots = sourceRoots([join(ctx.env.home, ".cursor")], ctx.roots, [".cursor"])
  const paths = roots.flatMap((root) => glob(join(root, "chats"), "*/*/store.db"))
  return flatParallel(recent(paths), ctx.workers, cursorDb)
}

async function cursorDb(path: string): Promise<readonly Session[]> {
  const rows = withReadDb(path, (db) => db.all("select data from blobs"))
  if (rows === undefined) return []
  let first = ""
  let last = ""
  for (const row of rows) {
    const decoded = utf8OrUndefined(cellBytes(row, "data"))
    const data = decoded === undefined ? undefined : asMap(parseJson(decoded))
    if (data === undefined || data["role"] !== "user") continue
    const prompt = cursorPrompt(contentOf(data["content"]))
    if (!prompt) continue
    first = first || prompt
    last = prompt
  }
  if (!first) return []
  const mtime = await fileTime(path)
  return [
    session({
      platform: "cursor-cli",
      id: parentName(path),
      path,
      cwd: null,
      createdAt: mtime,
      updatedAt: mtime,
      provider: "cursor",
      model: null,
      firstUserMessage: first,
      usage: { blob_count: rows.length },
      lastUserMessage: last,
    }),
  ]
}

function cursorPrompt(value: string): string {
  const start = value.indexOf("<user_query>")
  const end = value.indexOf("</user_query>")
  if (start >= 0 && end > start) return value.slice(start + "<user_query>".length, end).trim()
  if (value.trimStart().startsWith("<user_info>")) return ""
  return value.trim()
}
