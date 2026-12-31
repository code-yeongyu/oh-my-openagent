import { Buffer } from "node:buffer"
import { randomUUID } from "node:crypto"
import { join } from "node:path"
import { constants, lstat, open, readFile, rename, type Stats } from "../fs/resilient"
import { createNodeGitExec } from "../git"
import type { MemoryIdentityPaths } from "../identity"
import { createLockRecord, reflectionSchedulerLockPath, withLock } from "../locks"
import { writeJsonAtomic } from "./reservation-files"

export interface DreamBudgetMiss {
  readonly systemTree: string
  readonly totalTokens: number
  readonly targetTokens: number
  readonly files: readonly { readonly path: string; readonly tokens: number }[]
  readonly at: string
  readonly shown?: true
}

const historyPath = (paths: MemoryIdentityPaths) => join(paths.runtime, "dream", "budget-misses.json")
const treeId = /^(?:[a-f0-9]{40}|[a-f0-9]{64})$/

async function systemTree(repo: string, revision: string) {
  const result = await createNodeGitExec().run(["ls-tree", "-d", revision, "--", "system"], {
    cwd: repo,
    timeoutMs: 5000,
  })
  if (result.code !== 0) throw new Error(result.stderr)
  if (!result.stdout) return undefined
  const tree = /^040000 tree ([0-9a-f]+)\tsystem\n?$/.exec(result.stdout)?.[1]
  if (!tree || !treeId.test(tree)) throw new Error("Invalid system tree entry")
  return tree
}

function valid(value: unknown): value is DreamBudgetMiss {
  if (!value || typeof value !== "object") return false
  const miss = value as Partial<DreamBudgetMiss>
  return (
    typeof miss.systemTree === "string" &&
    treeId.test(miss.systemTree) &&
    typeof miss.at === "string" &&
    Number.isFinite(Date.parse(miss.at)) &&
    (miss.shown === undefined || miss.shown === true) &&
    typeof miss.targetTokens === "number" &&
    Number.isSafeInteger(miss.targetTokens) &&
    miss.targetTokens > 0 &&
    typeof miss.totalTokens === "number" &&
    Number.isSafeInteger(miss.totalTokens) &&
    miss.totalTokens >= miss.targetTokens &&
    Array.isArray(miss.files) &&
    miss.files.length <= 3 &&
    miss.files.every(
      (file) =>
        typeof file?.path === "string" &&
        file.path.startsWith("system/") &&
        Number.isSafeInteger(file.tokens) &&
        file.tokens >= 0,
    )
  )
}

// Eight records with at most 24 paths, including JSON escaping.
const MAX_HISTORY_BYTES = 256 * 1024
const unpersisted = new Map<string, Set<string>>()

async function historyStat(path: string): Promise<Stats | "missing" | "unreadable"> {
  try {
    return await lstat(path)
  } catch (error) {
    if (error instanceof Error && "code" in error && error.code === "ENOENT") return "missing"
    console.warn("Could not inspect dream budget history", path, error)
    return "unreadable"
  }
}

async function readHistoryFile(path: string, before: Stats): Promise<string> {
  if (!before.isFile() || before.size > MAX_HISTORY_BYTES) throw new Error("Expected a regular, bounded history file")
  const handle = await open(path, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0))
  try {
    const after = await handle.stat()
    if (!after.isFile() || before.ino !== after.ino || before.dev !== after.dev || before.size !== after.size)
      throw new Error("History file changed before read")
    const bytes = await readFile(handle)
    if (bytes.length !== after.size) throw new Error("Incomplete history read")
    return bytes.toString("utf8")
  } finally {
    await handle.close()
  }
}

async function writeHistory(path: string, records: DreamBudgetMiss[]) {
  try {
    // Match writeJsonAtomic's indentation and trailing newline. Drop the oldest first.
    while (Buffer.byteLength(JSON.stringify(records, null, 2)) + 1 > MAX_HISTORY_BYTES) records.shift()
    await writeJsonAtomic(path, records)
    return true
  } catch (error) {
    console.warn("Could not write dream budget history", error)
    return false
  }
}

// Once per state is per device. Released versions leave this file alone and record no miss
// when they finish a run. All readers and writers hold the reflection scheduler lock.
async function readMisses(path: string): Promise<DreamBudgetMiss[] | undefined> {
  const before = await historyStat(path)
  if (before === "missing") return []
  if (before === "unreadable") return undefined
  const text = await readHistoryFile(path, before).catch((error) => {
    console.warn("Could not read dream budget history", path, error)
    return undefined
  })
  if (text === undefined) return undefined
  let raw: unknown
  try {
    raw = JSON.parse(text)
    if (!Array.isArray(raw)) throw new Error("Invalid budget miss history")
  } catch {
    console.warn("Invalid dream budget history", path)
    try {
      await rename(path, path + ".invalid-" + randomUUID())
      return []
    } catch (error) {
      console.warn("Could not move invalid history aside", error)
      return undefined
    }
  }
  const unique = new Map<string, DreamBudgetMiss>()
  for (const item of raw) {
    if (!valid(item)) continue
    unique.delete(item.systemTree)
    unique.set(item.systemTree, item)
  }
  const records = [...unique.values()].slice(-8)
  if (records.length !== raw.length) {
    console.warn("Discarded invalid or excess dream budget records", path)
    await writeHistory(path, records)
  }
  return records
}

export async function pressureMissed(paths: MemoryIdentityPaths): Promise<boolean> {
  const records = await readMisses(historyPath(paths))
  if (!records?.length) return false
  try {
    const tree = await systemTree(paths.repo, "HEAD")
    return records.some((miss) => miss.systemTree === tree)
  } catch (error) {
    console.warn("Could not check the system tree for dream pressure", error)
    return false
  }
}

async function updateHistory(
  paths: MemoryIdentityPaths,
  update: (records: DreamBudgetMiss[]) => Promise<DreamBudgetMiss[] | undefined>,
) {
  const path = historyPath(paths)
  return withLock(
    reflectionSchedulerLockPath(paths.locks),
    await createLockRecord("reflection-scheduler"),
    async () => {
      const records = await readMisses(path)
      if (!records) return false
      const next = await update(records)
      const delivered = unpersisted.get(path)
      if (!next && !delivered) return true
      const updated = (next ?? records).map((miss) =>
        delivered?.has(miss.systemTree) ? { ...miss, shown: true as const } : miss,
      )
      if (!(await writeHistory(path, updated))) return false
      unpersisted.delete(path)
      return true
    },
    { waitTimeoutMs: 5000 },
  )
}

/** The result reports tree equality even if persisting the miss failed. */
export async function recordDreamBudgetMiss(
  paths: MemoryIdentityPaths,
  revision: string,
  validatedTip: string,
  result: Omit<DreamBudgetMiss, "systemTree" | "shown">,
): Promise<boolean> {
  const tree = await systemTree(paths.repo, revision)
  if (!tree || tree !== (await systemTree(paths.repo, validatedTip))) return false
  await updateHistory(paths, async (records) => {
    const previous = records.find((miss) => miss.systemTree === tree)
    const miss: DreamBudgetMiss = { ...result, systemTree: tree, shown: previous?.shown }
    return [...records.filter((item) => item !== previous).slice(-7), miss]
  })
  return true
}

export async function deliverDreamBudgetMiss(paths: MemoryIdentityPaths, append: (miss: DreamBudgetMiss) => void) {
  const path = historyPath(paths)
  const status = await historyStat(path)
  if (typeof status === "string") return status === "missing"
  return updateHistory(paths, async (records) => {
    const pending = records.filter((miss) => !miss.shown)
    if (!pending.length) return
    const tree = await systemTree(paths.repo, "HEAD")
    const miss = pending.find((item) => item.systemTree === tree)
    if (!miss) return
    // An append and its durable acknowledgement cannot be atomic. Retry only the
    // acknowledgement if this process already delivered the notice.
    const delivered = unpersisted.get(path) ?? new Set<string>()
    if (!delivered.has(miss.systemTree)) {
      append(miss)
      delivered.add(miss.systemTree)
      unpersisted.set(path, delivered)
    }
    return records
  })
}
