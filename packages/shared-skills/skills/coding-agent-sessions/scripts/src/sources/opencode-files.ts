// OpenCode's file stores, used when no database answers or when extra roots name a store: `messages/ses_*` folders
// joined with `parts/<message id>/*.json`, and `storage/session/<hash>/ses_*.json` records.
import { basename, dirname, join } from "node:path"
import { glob, pool, readJson, stem } from "../fsx.ts"
import { asInt, asMap, asText, type JsonMap } from "../json.ts"
import { unixMillis } from "../time.ts"
import { type Session, session } from "../types.ts"

export async function fileSessions(roots: readonly string[], workers: number): Promise<readonly Session[]> {
  const messageDirs = roots.flatMap((root) => glob(join(root, "messages"), "ses_*", "dirs"))
  const sessions = await pool(messageDirs, workers, (dir) => fileSession(dirname(dirname(dir)), dir))
  return sessions.filter((item): item is Session => item !== undefined)
}

async function readMap(path: string): Promise<JsonMap | undefined> {
  return asMap(await readJson(path))
}

async function fileSession(root: string, messageDir: string): Promise<Session | undefined> {
  const messages = glob(messageDir, "*.json").toSorted((left, right) =>
    basename(left) < basename(right) ? -1 : basename(left) > basename(right) ? 1 : 0,
  )
  const firstPath = messages[0]
  const first = firstPath === undefined ? undefined : await readMap(firstPath)
  if (first === undefined) return undefined
  const id = asText(first["sessionID"]) || basename(messageDir)
  const model = asMap(first["model"]) ?? {}
  const pathInfo = asMap(first["path"]) ?? {}
  const stamps: number[] = []
  for (const path of messages) {
    const created = asInt(asMap((await readMap(path))?.["time"])?.["created"])
    if (created !== undefined) stamps.push(created)
  }
  const { firstPrompt, lastPrompt } = await promptEdges(root, id, messages)
  return session({
    platform: "opencode",
    id,
    path: messageDir,
    cwd: asText(pathInfo["cwd"]) ?? null,
    createdAt: unixMillis(stamps.length > 0 ? Math.min(...stamps) : undefined),
    updatedAt: unixMillis(stamps.length > 0 ? Math.max(...stamps) : undefined),
    provider: asText(model["providerID"]) ?? null,
    model: asText(model["modelID"]) ?? null,
    firstUserMessage: firstPrompt,
    usage: { message_count: messages.length },
    lastUserMessage: lastPrompt,
  })
}

async function promptEdges(
  root: string,
  id: string,
  messages: readonly string[],
): Promise<{ firstPrompt: string; lastPrompt: string }> {
  let firstPrompt = ""
  let lastPrompt = ""
  for (const path of messages) {
    const data = await readMap(path)
    if (data === undefined || data["role"] !== "user") continue
    for (const part of glob(join(root, "parts", asText(data["id"]) || ""), "*.json")) {
      const partData = await readMap(part)
      if (partData === undefined || partData["sessionID"] !== id) continue
      const value = asText(partData["text"])
      if (!value) continue
      firstPrompt = firstPrompt || value
      lastPrompt = value
    }
  }
  return { firstPrompt, lastPrompt }
}

export async function storageSessions(roots: readonly string[]): Promise<readonly Session[]> {
  const sessions: Session[] = []
  for (const root of roots) {
    for (const path of glob(join(root, "storage", "session"), "*/ses_*.json")) {
      const info = await readMap(path)
      if (info === undefined) continue
      const time = asMap(info["time"]) ?? {}
      sessions.push(
        session({
          platform: "opencode",
          id: asText(info["id"]) || stem(path),
          path,
          cwd: asText(info["directory"]) ?? null,
          createdAt: unixMillis(asInt(time["created"])),
          updatedAt: unixMillis(asInt(time["updated"])),
          provider: null,
          model: null,
          firstUserMessage: asText(info["title"]) || "",
          usage: {},
          parentId: asText(info["parentID"]) ?? null,
          agent: asText(info["agent"]) ?? null,
        }),
      )
    }
  }
  return sessions
}
