import { randomUUID } from "node:crypto"
import { join } from "node:path"
import { existsSync, readFile, rename } from "../fs/resilient"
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
  /** Absent while pending. False retires a stale notice while retaining its pressure gate. */
  readonly shown?: boolean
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
    (miss.shown === undefined || typeof miss.shown === "boolean") &&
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

// Once per state is per device. Released versions leave this file alone and record no miss
// when they finish a run. All readers and writers hold the reflection scheduler lock.
async function readMisses(path: string): Promise<DreamBudgetMiss[]> {
  let raw: unknown
  try {
    raw = JSON.parse(await readFile(path, "utf8"))
    if (!Array.isArray(raw)) throw new Error("Invalid budget miss history")
  } catch (error) {
    if (error instanceof Error && "code" in error && error.code === "ENOENT") return []
    console.warn("Could not read dream budget history", path)
    await rename(path, path + ".invalid-" + randomUUID()).catch((error) =>
      console.warn("Could not move invalid history aside", error),
    )
    return []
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
    await writeJsonAtomic(path, records).catch((error) => console.warn("Could not repair dream budget history", error))
  }
  return records
}

export async function pressureMissed(paths: MemoryIdentityPaths): Promise<boolean> {
  const records = await readMisses(historyPath(paths))
  if (!records.length) return false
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
  await withLock(
    reflectionSchedulerLockPath(paths.locks),
    await createLockRecord("reflection-scheduler"),
    async () => {
      const next = await update(await readMisses(path))
      if (next) await writeJsonAtomic(path, next)
    },
    { waitTimeoutMs: 5000 },
  )
}

export async function recordDreamBudgetMiss(
  paths: MemoryIdentityPaths,
  revision: string,
  result: Omit<DreamBudgetMiss, "systemTree" | "shown">,
): Promise<void> {
  const tree = await systemTree(paths.repo, revision)
  if (!tree) throw new Error("Missing system tree for dream budget miss")
  await updateHistory(paths, async (records) => {
    const previous = records.find((miss) => miss.systemTree === tree)
    const miss = { ...result, systemTree: tree, shown: previous?.shown === true ? true : undefined }
    return [...records.filter((item) => item !== previous).slice(-7), miss]
  })
}

export async function deliverDreamBudgetMiss(paths: MemoryIdentityPaths, append: (miss: DreamBudgetMiss) => void) {
  if (!existsSync(historyPath(paths))) return
  await updateHistory(paths, async (records) => {
    if (!records.some((miss) => miss.shown === undefined)) return
    const tree = await systemTree(paths.repo, "HEAD")
    return records.map((miss) => {
      if (miss.shown !== undefined) return miss
      const shown = miss.systemTree === tree
      if (shown) append(miss)
      return { ...miss, shown }
    })
  })
}
