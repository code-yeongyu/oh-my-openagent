// Sources whose transcripts are JSONL in their own row shapes: OpenClaw and Qwen (the common shape), Droid
// (a settings sidecar, system reminders dropped) and Kimi (`TurnBegin` rows in a `wire.jsonl` per session).
import { join } from "node:path"
import { fileTime, glob, iterJsonl, parentName, readJson, recent, stem, withSuffix } from "../fsx.ts"
import { asMap, asText } from "../json.ts"
import { unixSeconds } from "../time.ts"
import { flatParallel, jsonlParallel } from "../transcript.ts"
import { type Scanner, type Session, session } from "../types.ts"
import { numericFields, sourceRoots, withoutSystemReminders } from "./common.ts"

export const scanOpenclaw: Scanner = async (ctx) => {
  const roots = sourceRoots([join(ctx.env.home, ".openclaw")], ctx.roots, [".openclaw"])
  const paths = roots.flatMap((root) => [
    ...glob(join(root, "agents"), "*/sessions/*.jsonl"),
    ...glob(join(root, "sessions"), "*.jsonl"),
    ...glob(join(root, "session-backups"), "*/*.jsonl"),
    ...glob(join(root, "session-backups"), "*/sessions/*.jsonl"),
  ])
  return jsonlParallel(recent(paths), ctx.workers, "openclaw", stem)
}

export const scanQwen: Scanner = async (ctx) => {
  const roots = sourceRoots([join(ctx.env.home, ".qwen")], ctx.roots, [".qwen"])
  const paths = roots.flatMap((root) => glob(join(root, "projects"), "*/chats/*.jsonl"))
  return jsonlParallel(recent(paths), ctx.workers, "qwen", stem)
}

export const scanDroid: Scanner = async (ctx) => {
  const roots = sourceRoots([join(ctx.env.home, ".factory")], ctx.roots, [".factory"])
  const paths = roots.flatMap((root) => glob(join(root, "sessions"), "*/*.jsonl"))
  return flatParallel(recent(paths), ctx.workers, async (path) => [await droidSession(path)])
}

async function droidSession(path: string): Promise<Session> {
  let id = stem(path)
  let cwd: string | undefined
  let created: string | undefined
  let updated: string | undefined
  let first = ""
  let last = ""
  const prompts: string[] = []
  const settings = asMap(await readJson(withSuffix(path, ".settings.json"))) ?? {}
  for await (const row of iterJsonl(path)) {
    const stamp = asText(row["timestamp"])
    created = created || stamp
    updated = stamp || updated
    if (row["type"] === "session_start") {
      id = asText(row["id"]) || id
      cwd = cwd || asText(row["cwd"])
    }
    const message = asMap(row["message"]) ?? {}
    if (message["role"] !== "user") continue
    const prompt = withoutSystemReminders(message["content"])
    if (!prompt) continue
    first = first || prompt
    last = prompt
    prompts.push(prompt)
  }
  const mtime = await fileTime(path)
  return session({
    platform: "droid",
    id,
    path,
    cwd: cwd ?? null,
    createdAt: created || mtime,
    updatedAt: updated || created || mtime,
    provider: null,
    model: asText(settings["model"]) || null,
    firstUserMessage: first,
    usage: numericFields(asMap(settings["tokenUsage"])),
    lastUserMessage: last,
    userMessages: prompts,
  })
}

export const scanKimi: Scanner = async (ctx) => {
  const roots = sourceRoots([join(ctx.env.home, ".kimi")], ctx.roots, [".kimi"])
  const paths = roots.flatMap((root) => glob(join(root, "sessions"), "*/*/wire.jsonl"))
  return flatParallel(recent(paths), ctx.workers, async (path) => [await kimiSession(path)])
}

async function kimiSession(path: string): Promise<Session> {
  let first = ""
  let last = ""
  let created: string | null = null
  let updated: string | null = null
  const prompts: string[] = []
  for await (const row of iterJsonl(path)) {
    const stamp = row["timestamp"]
    const moment = unixSeconds(typeof stamp === "number" ? stamp : undefined)
    created = created || moment
    updated = moment || updated
    const payload = asMap(row["payload"]) ?? {}
    const prompt = row["type"] === "TurnBegin" ? asText(payload["user_input"]) : undefined
    if (!prompt) continue
    first = first || prompt
    last = prompt
    prompts.push(prompt)
  }
  const mtime = await fileTime(path)
  return session({
    platform: "kimi",
    id: parentName(path),
    path,
    cwd: null,
    createdAt: created || mtime,
    updatedAt: updated || mtime,
    provider: "moonshot",
    model: null,
    firstUserMessage: first,
    usage: {},
    lastUserMessage: last,
    userMessages: prompts,
  })
}
