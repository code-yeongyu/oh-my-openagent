// Sources that keep one JSON document per session: Amp threads, Gemini chats, Codebuff chats and the task histories
// of the Roo Code, Kilo Code and Cline VS Code extensions.
import { join } from "node:path"
import { fileTime, glob, parentName, readJson, recent, stem } from "../fsx.ts"
import { asInt, asList, asMap, asText, mapsOf } from "../json.ts"
import { unixMillis } from "../time.ts"
import { envPath, flatParallel } from "../transcript.ts"
import { type ScanContext, type Scanner, type Session, session } from "../types.ts"
import { fileUriPath, messageEdges, sourceRoots, tagModel } from "./common.ts"

export const scanAmp: Scanner = async (ctx) => {
  const roots = sourceRoots([join(ctx.env.home, ".local", "share", "amp")], ctx.roots, ["amp", ".local/share/amp"])
  const paths = roots.flatMap((root) => glob(join(root, "threads"), "T-*.json"))
  return flatParallel(recent(paths), ctx.workers, ampSessions)
}

async function ampSessions(path: string): Promise<readonly Session[]> {
  const data = asMap(await readJson(path))
  if (data === undefined) return []
  const messages = mapsOf(data["messages"])
  const { first, last } = messageEdges(messages)
  const initial = asMap(asMap(data["env"])?.["initial"]) ?? {}
  const tree = asMap(asList(initial["trees"])?.[0])
  const mtime = await fileTime(path)
  return [
    session({
      platform: "amp",
      id: asText(data["id"]) || stem(path),
      path,
      cwd: fileUriPath(tree === undefined ? undefined : asText(tree["uri"])),
      createdAt: unixMillis(asInt(data["created"])) || mtime,
      updatedAt: mtime,
      provider: null,
      model: tagModel(initial["tags"]),
      firstUserMessage: first,
      usage: { message_count: messages.length },
      lastUserMessage: last,
    }),
  ]
}

export const scanGemini: Scanner = async (ctx) => {
  const roots = sourceRoots([join(ctx.env.home, ".gemini")], ctx.roots, [".gemini"])
  const paths = roots.flatMap((root) => glob(join(root, "tmp"), "*/chats/*.json"))
  return flatParallel(recent(paths), ctx.workers, geminiSessions)
}

async function geminiSessions(path: string): Promise<readonly Session[]> {
  const data = asMap(await readJson(path))
  if (data === undefined) return []
  const messages = mapsOf(data["messages"])
  const { first, last } = messageEdges(messages, ["user"])
  const mtime = await fileTime(path)
  return [
    session({
      platform: "gemini",
      id: asText(data["sessionId"]) || stem(path),
      path,
      cwd: asText(data["projectHash"]) ?? null,
      createdAt: asText(data["startTime"]) || mtime,
      updatedAt: asText(data["lastUpdated"]) || mtime,
      provider: "google",
      model: null,
      firstUserMessage: first,
      usage: { message_count: messages.length },
      lastUserMessage: last,
    }),
  ]
}

export const scanCodebuff: Scanner = async (ctx) => {
  const defaults = ["manicode", "manicode-dev", "manicode-staging", "codebuff"].map((name) =>
    join(ctx.env.home, ".config", name),
  )
  const roots = sourceRoots(defaults, ctx.roots, ["manicode", "codebuff"])
  const paths = roots.flatMap((root) => glob(join(root, "projects"), "*/chats/*/chat-messages.json"))
  return flatParallel(recent(paths), ctx.workers, (path) => chatSessions("codebuff", path, ["user", "human"]))
}

async function chatSessions(platform: string, path: string, roleKeys: readonly string[]): Promise<readonly Session[]> {
  const rows = mapsOf(await readJson(path))
  if (rows.length === 0) return []
  const { first, last } = messageEdges(rows, roleKeys)
  const mtime = await fileTime(path)
  return [
    session({
      platform,
      id: parentName(path),
      path,
      cwd: null,
      createdAt: mtime,
      updatedAt: mtime,
      provider: null,
      model: null,
      firstUserMessage: first,
      usage: { message_count: rows.length },
      lastUserMessage: last,
    }),
  ]
}

export const scanRooCode: Scanner = (ctx) => scanTaskDirs(ctx, "roo-code", "rooveterinaryinc.roo-cline")
export const scanKiloCode: Scanner = (ctx) => scanTaskDirs(ctx, "kilo-code", "kilocode.kilo-code")
export const scanCline: Scanner = (ctx) => scanTaskDirs(ctx, "cline", "saoudrizwan.claude-dev")

/** The `globalStorage/<extension>` folder of VS Code on macOS, Linux and Windows. */
export function vscodeStorage(ctx: ScanContext, extension: string): readonly (string | undefined)[] {
  const appdata = envPath(ctx.env, "APPDATA")
  return [
    join(ctx.env.home, "Library", "Application Support", "Code", "User", "globalStorage", extension),
    join(ctx.env.home, ".config", "Code", "User", "globalStorage", extension),
    appdata === undefined ? undefined : join(appdata, "Code", "User", "globalStorage", extension),
  ]
}

async function scanTaskDirs(ctx: ScanContext, platform: string, extension: string): Promise<readonly Session[]> {
  const roots = sourceRoots(vscodeStorage(ctx, extension), ctx.roots, [extension])
  const paths = roots.flatMap((root) => glob(join(root, "tasks"), "*/api_conversation_history.json"))
  return flatParallel(recent(paths), ctx.workers, (path) => chatSessions(platform, path, ["user"]))
}
