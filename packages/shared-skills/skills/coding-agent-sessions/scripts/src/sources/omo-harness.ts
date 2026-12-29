// Threads started through the fap-drivers skill, formerly omo-harness (agy, agy-acp, claude sdk/print/terminal, codex app-server/exec/
// terminal, omp, omo, omo-compatible). Each `<state>/threads/<id>/` holds `thread.json` (the record), `session.json`
// (the harness's own session id and file, linked here, never copied) and `turns/tNNNN/{request,result}.json`.
import { dirname, join } from "node:path"
import { fileTime, glob, readJson, recent } from "../fsx.ts"
import { asMap, asNumber, asText, type Json, type JsonMap } from "../json.ts"
import { envPath, flatParallel } from "../transcript.ts"
import { type Scanner, type Session, type SessionLink, session } from "../types.ts"
import { sourceRoots } from "./common.ts"

const NATIVE_PLATFORM: Readonly<Record<string, string>> = {
  claude: "claude",
  codex: "codex",
  omp: "oh-my-pi",
  omo: "senpi",
  "omo-compatible": "senpi",
  agy: "agy",
  "agy-acp": "agy",
}

/** The token counters of `result.json` `usage`, summed over the thread's turns, and its `cost_usd` as `cost_total`. */
const USAGE_KEYS = [
  "input_tokens",
  "output_tokens",
  "cache_read_tokens",
  "cache_write_tokens",
  "thinking_tokens",
  "total_tokens",
] as const

export const scanOmoHarness: Scanner = async (ctx) => {
  const state = join(ctx.env.home, ".local", "state")
  const roots = sourceRoots(
    [
      envPath(ctx.env, "FAP_DRIVERS_STATE"),
      envPath(ctx.env, "OMO_HARNESS_STATE"),
      join(state, "fap-drivers"),
      join(state, "omo-harness"),
      join(state, "omo-agy"),
    ],
    ctx.roots,
    ["omo-harness"],
  )
  const records = roots.flatMap((root) => glob(join(root, "threads"), "*/thread.json"))
  return flatParallel(recent(records), ctx.workers, threadSession)
}

async function readMap(path: string): Promise<JsonMap | undefined> {
  return asMap(await readJson(path))
}

async function threadSession(path: string): Promise<readonly Session[]> {
  const thread = await readMap(path)
  const id = thread === undefined ? undefined : asText(thread["thread"])
  if (thread === undefined || !id) return []
  const dir = dirname(path)
  const prompts: string[] = []
  const usage: { [key: string]: Json } = {}
  let cost = 0
  let costSeen = false
  const turns = glob(join(dir, "turns"), "t*", "dirs")
  for (const turn of turns) {
    const message = asText((await readMap(join(turn, "request.json")))?.["message"])
    if (message) prompts.push(message)
    const result = await readMap(join(turn, "result.json"))
    const turnUsage = asMap(result?.["usage"]) ?? {}
    for (const key of USAGE_KEYS) {
      const amount = asNumber(turnUsage[key])
      if (amount !== undefined) usage[key] = (asNumber(usage[key]) ?? 0) + amount
    }
    const turnCost = asNumber(result?.["cost_usd"])
    if (turnCost !== undefined) {
      cost += turnCost
      costSeen = true
    }
  }
  if (costSeen) usage["cost_total"] = cost
  const harness = asText(thread["harness"]) || ""
  const surface = asText(thread["surface"])
  const mtime = await fileTime(path)
  const created = asText(thread["created_at"]) || mtime
  const link = await nativeLink(dir, harness)
  return [
    session({
      platform: "omo-harness",
      id,
      path,
      cwd: asText(thread["cwd"]) ?? null,
      createdAt: created,
      updatedAt: asText(thread["updated_at"]) || created,
      provider: null,
      model: asText(thread["model"]) || null,
      firstUserMessage: prompts[0] ?? "",
      usage: { turn_count: turns.length, ...usage },
      parentId: asText(thread["parent_thread"]) || null,
      agent: surface ? `${harness}/${surface}` : harness || null,
      lastUserMessage: prompts.at(-1) ?? "",
      userMessages: prompts,
      ...(link === undefined ? {} : { links: [link] }),
    }),
  ]
}

async function nativeLink(dir: string, harness: string): Promise<SessionLink | undefined> {
  const platform = NATIVE_PLATFORM[harness]
  const native = await readMap(join(dir, "session.json"))
  const id = native === undefined ? undefined : asText(native["id"])
  if (platform === undefined || !id) return undefined
  return { platform, id, path: asText(native?.["file"]) || null }
}
