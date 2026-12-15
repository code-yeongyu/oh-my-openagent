// Aider (one Markdown history per repository, one session per "# aider chat started at" block) and Kiro (a
// `sessions/cli/<id>.json` state file paired with a `<id>.jsonl` prompt log).
import { dirname, join } from "node:path"
import { fileTime, glob, iterJsonl, parentName, readJson, readText, recent, stem, withSuffix } from "../fsx.ts"
import { asList, asMap, asText, type Json } from "../json.ts"
import { unixSeconds } from "../time.ts"
import { flatParallel } from "../transcript.ts"
import { type Scanner, type Session, session } from "../types.ts"
import { boundedNamed, sourceRoots } from "./common.ts"

const AIDER_HISTORY = ".aider.chat.history.md"
const AIDER_BLOCK = "# aider chat started at "

export const scanAider: Scanner = async (ctx) => {
  const roots = sourceRoots([join(ctx.env.home, "local-workspaces"), join(ctx.env.home, "indent")], ctx.roots, [
    "local-workspaces",
  ])
  const paths = roots.flatMap((root) => boundedNamed(root, AIDER_HISTORY))
  return flatParallel(recent(paths), ctx.workers, aiderSessions)
}

async function aiderSessions(path: string): Promise<readonly Session[]> {
  const text = (await readText(path)) ?? ""
  const mtime = await fileTime(path)
  const sessions: Session[] = []
  for (const block of text.split(AIDER_BLOCK)) {
    if (block.trim() === "") continue
    const newline = block.indexOf("\n")
    const firstLine = newline === -1 ? block : block.slice(0, newline)
    const body = newline === -1 ? "" : block.slice(newline + 1)
    const stamp = firstLine.trim()
    const prompt = firstAiderPrompt(body)
    sessions.push(
      session({
        platform: "aider",
        id: `${parentName(path)}-${stamp.replaceAll(":", "-").replaceAll(" ", "-")}`,
        path,
        cwd: dirname(path),
        createdAt: stamp,
        updatedAt: mtime,
        provider: null,
        model: null,
        firstUserMessage: prompt,
        usage: {},
        lastUserMessage: prompt,
      }),
    )
  }
  return sessions
}

function firstAiderPrompt(body: string): string {
  for (const line of body.split(/\r\n|\r|\n/)) if (line.startsWith("#### ")) return line.slice("#### ".length).trim()
  return ""
}

export const scanKiro: Scanner = async (ctx) => {
  const roots = sourceRoots([join(ctx.env.home, ".kiro")], ctx.roots, [".kiro", "kiro"])
  const paths = roots.flatMap((root) => glob(join(root, "sessions", "cli"), "*.json"))
  return flatParallel(recent(paths), ctx.workers, kiroSessions)
}

async function kiroSessions(path: string): Promise<readonly Session[]> {
  const data = asMap(await readJson(path))
  if (data === undefined) return []
  const state = asMap(data["session_state"]) ?? {}
  const modelInfo = asMap(asMap(state["rts_model_state"])?.["model_info"]) ?? {}
  const turns = asMap(state["conversation_metadata"])?.["user_turn_metadatas"]
  const edges = await kiroPromptEdges(withSuffix(path, ".jsonl"))
  if (!edges.first) return []
  const mtime = await fileTime(path)
  return [
    session({
      platform: "kiro",
      id: asText(data["session_id"]) || asText(data["sessionId"]) || stem(path),
      path,
      cwd: asText(data["cwd"]) ?? null,
      createdAt: edges.created || mtime,
      updatedAt: mtime,
      provider: "amazon-bedrock",
      model: asText(modelInfo["model_id"]) ?? null,
      firstUserMessage: edges.first,
      usage: Array.isArray(turns) ? { turn_count: turns.length } : {},
      lastUserMessage: edges.last,
    }),
  ]
}

async function kiroPromptEdges(path: string): Promise<{ first: string; last: string; created: string | null }> {
  let first = ""
  let last = ""
  let created: string | null = null
  for await (const row of iterJsonl(path)) {
    if (row["kind"] !== "Prompt") continue
    const data = asMap(row["data"]) ?? {}
    const prompt = kiroContent(data["content"])
    if (prompt) {
      first = first || prompt
      last = prompt
    }
    const stamp = (asMap(data["meta"]) ?? {})["timestamp"]
    if (created === null && typeof stamp === "number") created = unixSeconds(stamp)
  }
  return { first, last, created }
}

function kiroContent(value: Json | undefined): string {
  const items = asList(value)
  if (items === undefined) return asText(value) || ""
  const parts: string[] = []
  for (const item of items) {
    const map = asMap(item)
    if (map === undefined) continue
    const kind = asText(map["kind"])
    if (kind !== undefined && kind !== "text") continue
    const part = asText(map["data"]) || asText(map["text"]) || asText(map["content"]) || ""
    if (part) parts.push(part)
  }
  return parts.join("\n")
}
