// The Aside browser agent: per-user dirs `u/<n>/` with `sessions/<date>_<id>/messages.jsonl` transcripts and a
// `state.db` index whose fields win over the transcript's; `agents/*/sessions/` is a hardlink mirror, never scanned.
import { existsSync } from "node:fs"
import { basename, dirname, join } from "node:path"
import { fileTime, glob, iterJsonl, recent } from "../fsx.ts"
import { asMap, asText, type Json, parseJson } from "../json.ts"
import { cellNumber, cellText, withReadDb } from "../sqlite.ts"
import { unixMillis, unixSeconds } from "../time.ts"
import { contentText, flatParallel, mergeUsage } from "../transcript.ts"
import { type Scanner, type Session, session } from "../types.ts"
import { sourceRoots } from "./common.ts"

type StateRow = {
  readonly parentId: string | null
  readonly title: string | null
  readonly cwd: string | null
  readonly provider: string | null
  readonly model: string | null
  readonly createdAt: string | null
  readonly updatedAt: string | null
}

export const scanAside: Scanner = async (ctx) => {
  const roots = sourceRoots([join(ctx.env.home, ".aside")], ctx.roots, [".aside"])
  const sessions: Session[] = []
  for (const userDir of userDirs(roots)) {
    const index = stateIndex(join(userDir, "state.db"))
    const paths = glob(join(userDir, "sessions"), "*/messages.jsonl")
    sessions.push(
      ...(await flatParallel(recent(paths), ctx.workers, async (path) => [await asideSession(path, index)])),
    )
  }
  return sessions
}

function userDirs(roots: readonly string[]): readonly string[] {
  const dirs: string[] = []
  for (const root of roots) {
    const users = glob(join(root, "u"), "*", "dirs")
    if (users.length > 0) dirs.push(...users)
    else if (existsSync(join(root, "sessions"))) dirs.push(root)
  }
  return dirs
}

function modelFields(modelJson: string | null): { provider: string | null; model: string | null } {
  const data = modelJson ? asMap(parseJson(modelJson)) : undefined
  if (data === undefined) return { provider: null, model: null }
  return {
    provider: asText(data["provider"]) ?? null,
    model: (asText(data["modelId"]) || asText(data["model"])) ?? null,
  }
}

function stateIndex(dbPath: string): ReadonlyMap<string, StateRow> {
  const index = new Map<string, StateRow>()
  if (!existsSync(dbPath)) return index
  const rows =
    withReadDb(dbPath, (db) =>
      db.all("select id, parent_id, title, cwd, model, created_at, updated_at from sessions"),
    ) ?? []
  for (const row of rows) {
    const id = cellText(row, "id")
    if (id === null) continue
    const { provider, model } = modelFields(cellText(row, "model"))
    index.set(id, {
      parentId: cellText(row, "parent_id"),
      title: cellText(row, "title"),
      cwd: cellText(row, "cwd"),
      provider,
      model,
      createdAt: unixSeconds(cellNumber(row, "created_at") ?? undefined),
      updatedAt: unixSeconds(cellNumber(row, "updated_at") ?? undefined),
    })
  }
  return index
}

async function asideSession(path: string, index: ReadonlyMap<string, StateRow>): Promise<Session> {
  const dirName = basename(dirname(path))
  const separator = dirName.indexOf("_")
  const id = separator === -1 ? dirName : dirName.slice(separator + 1)
  const row = index.get(id)
  let first = ""
  let last = ""
  let provider: string | undefined
  let model: string | undefined
  let created: string | null = null
  let updated: string | null = null
  const prompts: string[] = []
  const usage: { [key: string]: Json } = {}
  for await (const data of iterJsonl(path)) {
    const stamp = data["timestamp"]
    const moment = typeof stamp === "number" ? unixMillis(Math.trunc(stamp)) : null
    created = created || moment
    updated = moment || updated
    const role = asText(data["role"])
    if (role === "user") {
      const prompt = contentText(data["content"])
      if (!prompt) continue
      first = first || prompt
      last = prompt
      prompts.push(prompt)
    } else if (role === "assistant") {
      provider = provider || asText(data["provider"])
      model = model || asText(data["model"])
      mergeUsage(usage, asMap(data["usage"]))
    }
  }
  const mtime = row?.createdAt && row.updatedAt ? null : await fileTime(path)
  return session({
    platform: "aside",
    id,
    path,
    cwd: row?.cwd ?? null,
    createdAt: row?.createdAt || created || mtime,
    updatedAt: row?.updatedAt || updated || created || mtime,
    provider: (row?.provider || provider) ?? null,
    model: (row?.model || model) ?? null,
    firstUserMessage: first,
    usage,
    parentId: row?.parentId ?? null,
    agent: row !== undefined && row.parentId !== null ? row.title : null,
    lastUserMessage: last,
    userMessages: prompts,
  })
}
