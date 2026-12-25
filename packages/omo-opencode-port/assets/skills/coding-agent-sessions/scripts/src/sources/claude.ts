import { join, sep } from "node:path"
import { existing, fileTime, firstJsonlRow, glob, readJson, recent, stem } from "../fsx.ts"
import { asMap, asText } from "../json.ts"
import { contentText, envPath, flatParallel, jsonlParallel } from "../transcript.ts"
import { type Scanner, type Session, session } from "../types.ts"

export const scanClaude: Scanner = async (ctx) => {
  const appdata = envPath(ctx.env, "APPDATA")
  const roots = existing([
    join(ctx.env.home, ".claude"),
    appdata === undefined ? undefined : join(appdata, "Claude"),
    ...ctx.roots,
  ])
  const mains: string[] = []
  const subagents: string[] = []
  for (const root of roots) {
    mains.push(...glob(join(root, "transcripts"), "*.jsonl"))
    mains.push(...glob(join(root, "projects"), "*/*.jsonl"))
    mains.push(...glob(join(root, "pre-compact-session-histories"), "*.jsonl"))
    subagents.push(...glob(join(root, "projects"), "*/*/subagents/**/agent-*.jsonl"))
  }
  const sessions = await jsonlParallel(recent(mains), ctx.workers, "claude", stem)
  const children = await flatParallel(recent(subagents), ctx.workers, async (path) => {
    const child = await subagentSession(path)
    return child === undefined ? [] : [child]
  })
  return [...sessions, ...children]
}

/** A Task or Workflow subagent: its id is the file's `agent-<id>`, its parent the folder above `subagents/`. */
async function subagentSession(path: string): Promise<Session | undefined> {
  const parts = path.split(sep)
  const at = parts.indexOf("subagents")
  if (at < 1) return undefined
  const meta = asMap(await readJson(join(path, "..", `${stem(path)}.meta.json`))) ?? {}
  const first = (await firstJsonlRow(path)) ?? {}
  const message = asMap(first["message"]) ?? {}
  const description = asText(meta["description"]) || ""
  const task = contentText(message["content"])
  const prompt = [description, task].filter((part) => part !== "").join("\n")
  const created = asText(first["timestamp"]) || (await fileTime(path))
  const id = stem(path)
  return session({
    platform: "claude",
    id: id.startsWith("agent-") ? id.slice("agent-".length) : id,
    path,
    cwd: asText(first["cwd"]) ?? null,
    createdAt: created,
    updatedAt: (await fileTime(path)) || created,
    provider: null,
    model: null,
    firstUserMessage: prompt,
    usage: {},
    parentId: parts[at - 1] ?? null,
    agent: asText(meta["agentType"]) ?? null,
    lastUserMessage: prompt,
  })
}
