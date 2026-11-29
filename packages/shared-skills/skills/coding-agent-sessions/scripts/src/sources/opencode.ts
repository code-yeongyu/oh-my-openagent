import { existsSync } from "node:fs"
import { join } from "node:path"
import { existing, expandHome } from "../fsx.ts"
import { asInt, asMap, asNumber, asText, type JsonMap, mapsOf, parseJson } from "../json.ts"
import { cellInt, cellNumber, cellText, type ReadDb, type SqlRow, withReadDb } from "../sqlite.ts"
import { unixMillis } from "../time.ts"
import { envPath } from "../transcript.ts"
import { type Exec, type ScanContext, type Scanner, type Session, session } from "../types.ts"
import { fileSessions, storageSessions } from "./opencode-files.ts"

const MAX_OPENCODE_SESSIONS = 50000
const MAX_OPENCODE_CLI_SESSIONS = 100
const OPENCODE_TIMEOUT_MS = 8000
const SESSION_COLUMNS =
  "id, title, directory, time_created, time_updated, cost, tokens_input, tokens_output, tokens_reasoning, tokens_cache_read, tokens_cache_write, model"
const SESSION_SQL = `select ${SESSION_COLUMNS}, parent_id, agent from session where time_archived is null order by time_updated desc limit ${MAX_OPENCODE_SESSIONS}`
const LEGACY_SESSION_SQL = `select ${SESSION_COLUMNS} from session where time_archived is null order by time_updated desc limit 2000`
const USAGE_COLUMNS: readonly (readonly [string, string])[] = [
  ["cost", "cost_total"],
  ["tokens_input", "input"],
  ["tokens_output", "output"],
  ["tokens_reasoning", "reasoning"],
  ["tokens_cache_read", "cacheRead"],
  ["tokens_cache_write", "cacheWrite"],
]

/** The database first (located through `opencode db path`), then the CLI's own list, then the file stores. */
export const scanOpencode: Scanner = async (ctx) => {
  if (ctx.roots.length === 0) {
    const fromDb = await dbSessions(ctx)
    if (fromDb.length > 0) return fromDb
    const fromCli = await cliSessions(ctx.exec)
    if (fromCli.length > 0) return fromCli
  }
  const appdata = envPath(ctx.env, "APPDATA")
  const roots = existing([
    envPath(ctx.env, "OPENCODE_HOME"),
    join(ctx.env.home, ".opencode"),
    join(ctx.env.home, ".local", "share", "opencode"),
    appdata === undefined ? undefined : join(appdata, "opencode"),
    ...ctx.roots,
  ])
  return [...(await fileSessions(roots, ctx.workers)), ...(await storageSessions(roots))]
}

async function opencodeText(exec: Exec, args: readonly string[]): Promise<string | undefined> {
  const result = await exec(["opencode", ...args], OPENCODE_TIMEOUT_MS)
  return result === undefined || result.code !== 0 ? undefined : result.stdout
}

async function dbPath(ctx: ScanContext): Promise<string | undefined> {
  const reported = (await opencodeText(ctx.exec, ["db", "path"]))?.trim()
  const appdata = envPath(ctx.env, "APPDATA")
  const candidates = [
    reported ? expandHome(reported, ctx.env.home) : undefined,
    join(ctx.env.home, ".local", "share", "opencode", "opencode.db"),
    appdata === undefined ? undefined : join(appdata, "opencode", "opencode.db"),
  ]
  return candidates.find((path) => path !== undefined && path !== "" && existsSync(path))
}

function sessionRows(db: ReadDb): readonly SqlRow[] {
  try {
    return db.all(SESSION_SQL)
  } catch (error) {
    if (!(error instanceof Error)) throw error
    return db.all(LEGACY_SESSION_SQL)
  }
}

async function dbSessions(ctx: ScanContext): Promise<readonly Session[]> {
  const path = await dbPath(ctx)
  if (path === undefined) return []
  return (withReadDb(path, sessionRows) ?? []).map(dbSession)
}

function dbSession(row: SqlRow): Session {
  const id = cellText(row, "id") || ""
  const model = asMap(parseJson(cellText(row, "model") || ""))
  const usage: { [key: string]: number } = {}
  for (const [column, key] of USAGE_COLUMNS) {
    const value = cellNumber(row, column)
    if (value !== null) usage[key] = value
  }
  return session({
    platform: "opencode",
    id,
    path: `opencode://${id}`,
    cwd: cellText(row, "directory"),
    createdAt: unixMillis(cellInt(row, "time_created") ?? undefined),
    updatedAt: unixMillis(cellInt(row, "time_updated") ?? undefined),
    provider: model === undefined ? null : (asText(model["providerID"]) ?? null),
    model: model === undefined ? null : (asText(model["id"]) ?? null),
    firstUserMessage: cellText(row, "title") || "",
    usage,
    parentId: cellText(row, "parent_id"),
    agent: cellText(row, "agent"),
  })
}

async function cliSessions(exec: Exec): Promise<readonly Session[]> {
  const text = await opencodeText(exec, [
    "session",
    "list",
    "--format",
    "json",
    "--max-count",
    String(MAX_OPENCODE_CLI_SESSIONS),
  ])
  if (text === undefined) return []
  const data = parseJson(text)
  return Array.isArray(data) ? mapsOf(data).map(cliSession) : []
}

function cliSession(item: JsonMap): Session {
  const id = asText(item["id"]) || ""
  const usage: { [key: string]: number } = {}
  const cost = asNumber(item["cost"])
  if (cost !== undefined) usage["cost_total"] = cost
  const tokens = asMap(item["tokens"])
  for (const key of ["input", "output", "reasoning", "cacheRead", "cacheWrite"] as const) {
    const value = asNumber(tokens?.[key])
    if (value !== undefined) usage[key] = value
  }
  return session({
    platform: "opencode",
    id,
    path: `opencode://${id}`,
    cwd: asText(item["directory"]) ?? null,
    createdAt: unixMillis(asInt(item["created"])),
    updatedAt: unixMillis(asInt(item["updated"])),
    provider: null,
    model: null,
    firstUserMessage: asText(item["title"]) || "",
    usage,
  })
}
