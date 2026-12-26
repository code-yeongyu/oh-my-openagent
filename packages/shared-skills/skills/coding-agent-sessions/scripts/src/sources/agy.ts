// Antigravity CLI (agy): `conversation_summaries.db` is the catalog (one row per conversation, parent links in
// `parent_conversation_id` or `conversation_parents`); `brain/<id>/.system_generated/logs/transcript_full.jsonl`
// holds the steps. A step with `type: "USER_INPUT"` is a user prompt; its `content` is the prompt text.
import { existsSync } from "node:fs"
import { basename, join } from "node:path"
import { fileTime, glob, iterJsonl, recent } from "../fsx.ts"
import { asList, asText, parseJson } from "../json.ts"
import { cellNumber, cellText, type ReadDb, type SqlRow, withReadDb } from "../sqlite.ts"
import { flatParallel } from "../transcript.ts"
import { type Scanner, type Session, session } from "../types.ts"
import { fileUriPath, sourceRoots } from "./common.ts"
import { readAgyDb } from "./agy-db.ts"

const SUMMARIES_SQL =
  "select conversation_id, step_count, last_modified_time, workspace_uris, agent_name, parent_conversation_id from conversation_summaries"

type Transcript = {
  readonly path: string | undefined
  readonly prompts: readonly string[]
  readonly created: string | null
}

export const scanAgy: Scanner = async (ctx) => {
  const roots = sourceRoots([join(ctx.env.home, ".gemini", "antigravity-cli")], ctx.roots, [
    ".gemini/antigravity-cli",
    "antigravity-cli",
  ])
  return (await flatParallel(roots, ctx.workers, scanRoot)).slice()
}

async function scanRoot(root: string): Promise<readonly Session[]> {
  const dbPath = join(root, "conversation_summaries.db")
  const catalog = existsSync(dbPath)
    ? (withReadDb(dbPath, readCatalog) ?? { rows: [], parents: new Map<string, string>() })
    : { rows: [], parents: new Map<string, string>() }
  const sessions: Session[] = []
  const seen = new Set<string>()
  for (const row of catalog.rows) {
    const id = cellText(row, "conversation_id")
    if (!id) continue
    seen.add(id)
    sessions.push(await catalogSession(root, dbPath, row, catalog.parents.get(id)))
  }
  const uncatalogued = new Set(
    recent([...glob(join(root, "brain"), "*", "dirs"), ...glob(join(root, "conversations"), "*.db")]).map((path) =>
      basename(path.startsWith(join(root, "conversations")) ? path.slice(0, -3) : path),
    ),
  )
  for (const id of uncatalogued) {
    if (seen.has(id)) continue
    const transcript = await readTranscript(root, id)
    if (transcript.path === undefined) continue
    const mtime = await fileTime(transcript.path)
    sessions.push(
      agySession({
        id,
        transcript,
        fallbackPath: transcript.path,
        cwd: null,
        created: transcript.created || mtime,
        updated: mtime,
        parentId: null,
        agent: null,
        steps: null,
      }),
    )
  }
  return sessions
}

function readCatalog(db: ReadDb): { readonly rows: readonly SqlRow[]; readonly parents: ReadonlyMap<string, string> } {
  const rows = db.all(SUMMARIES_SQL)
  const parents = new Map<string, string>()
  try {
    for (const edge of db.all("select conversation_id, parent_id from conversation_parents")) {
      const child = cellText(edge, "conversation_id")
      const parent = cellText(edge, "parent_id")
      if (child && parent) parents.set(child, parent)
    }
  } catch (error) {
    if (!(error instanceof Error)) throw error
  }
  return { rows, parents }
}

async function readTranscript(root: string, id: string): Promise<Transcript> {
  if (id === "." || id === ".." || /[\\/]/.test(id)) return { path: undefined, prompts: [], created: null }
  const logs = join(root, "brain", id, ".system_generated", "logs")
  const path = [join(logs, "transcript_full.jsonl"), join(logs, "transcript.jsonl")].find((candidate) =>
    existsSync(candidate),
  )
  if (path === undefined) {
    const dbPath = join(root, "conversations", `${id}.db`)
    if (!existsSync(dbPath)) return { path, prompts: [], created: null }
    const decoded = readAgyDb(dbPath)
    const rows = "kind" in decoded ? [] : decoded
    return {
      path: dbPath,
      prompts: rows.filter((row) => row["type"] === "USER_INPUT").map((row) => asText(row["content"]) ?? ""),
      created: rows.map((row) => asText(row["created_at"])).find((value) => value) ?? null,
    }
  }
  const prompts: string[] = []
  let created: string | null = null
  for await (const row of iterJsonl(path)) {
    created = created || asText(row["created_at"]) || null
    const content = asText(row["content"])
    if (row["type"] === "USER_INPUT" && content) prompts.push(content)
  }
  return { path, prompts, created }
}

async function catalogSession(
  root: string,
  dbPath: string,
  row: SqlRow,
  linkedParent: string | undefined,
): Promise<Session> {
  const id = cellText(row, "conversation_id") || ""
  const transcript = await readTranscript(root, id)
  const workspaces = asList(parseJson(cellText(row, "workspace_uris") || "[]")) ?? []
  const parentId = cellText(row, "parent_conversation_id") || linkedParent || null
  const updated = cellText(row, "last_modified_time") || (await fileTime(dbPath))
  const steps = cellNumber(row, "step_count")
  return agySession({
    id,
    transcript,
    fallbackPath: dbPath,
    cwd: fileUriPath(asText(workspaces[0])),
    created: transcript.created || updated,
    updated,
    parentId,
    agent: parentId === null ? null : cellText(row, "agent_name") || null,
    steps,
  })
}

type AgyFields = {
  readonly id: string
  readonly transcript: Transcript
  readonly fallbackPath: string
  readonly cwd: string | null
  readonly created: string | null
  readonly updated: string | null
  readonly parentId: string | null
  readonly agent: string | null
  readonly steps: number | null
}

function agySession(fields: AgyFields): Session {
  const { prompts } = fields.transcript
  return session({
    platform: "agy",
    id: fields.id,
    path: fields.transcript.path ?? fields.fallbackPath,
    cwd: fields.cwd,
    createdAt: fields.created,
    updatedAt: fields.updated,
    provider: "google",
    model: null,
    firstUserMessage: prompts[0] ?? "",
    usage: fields.steps === null ? {} : { step_count: fields.steps },
    parentId: fields.parentId,
    agent: fields.agent,
    lastUserMessage: prompts.at(-1) ?? "",
    userMessages: prompts,
  })
}
