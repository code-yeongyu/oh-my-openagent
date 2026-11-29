import { fileTime, iterJsonl, pool } from "./fsx.ts"
import { emptyFold, type FoldState, foldRow } from "./transcript-fold.ts"
import { type Env, type Session, session } from "./types.ts"

export { contentText, mergeUsage, nickRole, spawnInfo, userText } from "./transcript-fold.ts"

/** One session from a JSONL transcript in the common row shape (Claude, Codex rollouts, the pi family, ...). */
export async function jsonlSession(platform: string, path: string, fallbackId: string): Promise<Session> {
  const state: FoldState = emptyFold(fallbackId)
  const prompts: string[] = []
  for await (const row of iterJsonl(path)) {
    const prompt = foldRow(state, row)
    if (prompt !== "") prompts.push(prompt)
  }
  const mtime = state.createdAt && state.updatedAt ? null : await fileTime(path)
  const created = state.createdAt || mtime
  return session({
    platform,
    id: state.id,
    path,
    cwd: state.cwd ?? null,
    createdAt: created,
    updatedAt: state.updatedAt || created || mtime,
    provider: state.provider ?? null,
    model: state.model ?? null,
    firstUserMessage: state.firstUser,
    usage: { ...state.usage },
    parentId: state.parentId ?? null,
    agent: state.agent ?? null,
    lastUserMessage: state.lastUser,
    userMessages: prompts,
  })
}

export async function jsonlParallel(
  paths: readonly string[],
  workers: number,
  platform: string,
  fallbackId: (path: string) => string,
): Promise<Session[]> {
  return pool(paths, workers, (path) => jsonlSession(platform, path, fallbackId(path)))
}

export async function flatParallel(
  paths: readonly string[],
  workers: number,
  read: (path: string) => Promise<readonly Session[]>,
): Promise<Session[]> {
  return (await pool(paths, workers, read)).flat()
}

/** The value of an environment variable as a path, or `undefined` when it is unset or empty. */
export function envPath(env: Env, name: string): string | undefined {
  const value = env.get(name)
  if (value === undefined || value === "") return undefined
  return value === "~" || value.startsWith("~/") ? `${env.home}${value.slice(1)}` : value
}
