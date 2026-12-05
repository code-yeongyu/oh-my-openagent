import { join } from "node:path"
import { existing, glob, recent, stemId } from "../fsx.ts"
import { cellNumber, cellText, type ReadDb, type SqlRow, withReadDb } from "../sqlite.ts"
import { unixSeconds } from "../time.ts"
import { envPath, flatParallel, jsonlParallel, nickRole, spawnInfo } from "../transcript.ts"
import { type Scanner, type Session, session } from "../types.ts"

const THREAD_COLUMNS =
  "id, rollout_path, cwd, created_at, updated_at, model_provider, model, first_user_message, tokens_used"
const THREADS_SQL = `SELECT ${THREAD_COLUMNS}, source, agent_nickname, agent_role FROM threads`
const LEGACY_THREADS_SQL = `SELECT ${THREAD_COLUMNS} FROM threads`
const SPAWN_EDGES_SQL = "SELECT child_thread_id, parent_thread_id FROM thread_spawn_edges"

export const scanCodex: Scanner = async (ctx) => {
  const roots = existing([envPath(ctx.env, "CODEX_HOME"), join(ctx.env.home, ".codex"), ...ctx.roots])
  const dbPaths: string[] = []
  const rollouts: string[] = []
  for (const root of roots) {
    dbPaths.push(...glob(root, "state_*.sqlite"))
    rollouts.push(...glob(join(root, "sessions"), "**/rollout-*.jsonl"))
    rollouts.push(...glob(join(root, "archived_sessions"), "rollout-*.jsonl"))
  }
  const fromDb = await flatParallel(dbPaths, ctx.workers, async (path) => codexDb(path))
  const fromRollouts = await jsonlParallel(recent(rollouts), ctx.workers, "codex", (path) => stemId(path, "rollout-"))
  return [...fromDb, ...fromRollouts]
}

function threadRows(db: ReadDb): readonly SqlRow[] | undefined {
  const primary = withQuery(db, THREADS_SQL)
  return primary ?? withQuery(db, LEGACY_THREADS_SQL)
}

function withQuery(db: ReadDb, sql: string): readonly SqlRow[] | undefined {
  try {
    return db.all(sql)
  } catch (error) {
    if (error instanceof Error) return undefined
    throw error
  }
}

function spawnEdges(db: ReadDb): ReadonlyMap<string, string> {
  const edges = new Map<string, string>()
  for (const row of withQuery(db, SPAWN_EDGES_SQL) ?? []) {
    const child = cellText(row, "child_thread_id")
    const parent = cellText(row, "parent_thread_id")
    if (child !== null && parent !== null) edges.set(child, parent)
  }
  return edges
}

function codexDb(path: string): readonly Session[] {
  const read = withReadDb(path, (db) => {
    const edges = spawnEdges(db)
    const rows = threadRows(db)
    return rows === undefined ? undefined : { edges, rows }
  })
  if (read === undefined) return []
  return read.rows.map((row) => codexRow(path, row, read.edges))
}

function codexRow(path: string, row: SqlRow, edges: ReadonlyMap<string, string>): Session {
  const threadId = String(row["id"] ?? "None")
  const spawn = spawnInfo(cellText(row, "source") ?? undefined)
  const created = cellNumber(row, "created_at")
  const updated = cellNumber(row, "updated_at")
  return session({
    platform: "codex",
    id: threadId,
    path: cellText(row, "rollout_path") || path,
    cwd: cellText(row, "cwd"),
    createdAt: unixSeconds(created ?? undefined),
    updatedAt: unixSeconds(updated ?? undefined),
    provider: cellText(row, "model_provider"),
    model: cellText(row, "model"),
    firstUserMessage: cellText(row, "first_user_message") || "",
    usage: { total_tokens: cellNumber(row, "tokens_used") },
    parentId: (edges.get(threadId) || spawn.parentId) ?? null,
    agent:
      (nickRole(cellText(row, "agent_nickname") ?? undefined, cellText(row, "agent_role") ?? undefined) ||
        spawn.agent) ??
      null,
  })
}
