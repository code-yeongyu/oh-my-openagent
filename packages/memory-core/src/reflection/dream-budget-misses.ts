import { Buffer } from "node:buffer"
import { randomUUID } from "node:crypto"
import { constants, open, readFile, rename, type Stats } from "../fs/resilient"
import type { MemoryIdentityPaths } from "../identity"
import type { DreamBudgetIO } from "./dream-budget-loader"
import type { AppendDreamBudgetMiss, DreamBudgetMiss } from "./dream-budget-record"

// Eight records with at most 24 paths, including JSON escaping.
const MAX_HISTORY_BYTES = 256 * 1024
// Bundled copies share the acknowledgement until it reaches disk.
const key = Symbol.for("omo.memory.dream-budget.unpersisted")
type Delivered = Map<string, Set<string>>
const registry = globalThis as typeof globalThis & { [key]?: Delivered }
const unpersisted = (registry[key] ??= new Map<string, Set<string>>())

async function readHistoryFile(path: string, before: Stats): Promise<string> {
  if (!before.isFile()) throw new Error("Expected a regular history file")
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

async function moveInvalidHistory(path: string): Promise<DreamBudgetMiss[] | undefined> {
  console.warn("Invalid dream budget history", path)
  try {
    await rename(path, path + ".invalid-" + randomUUID())
    return []
  } catch (error) {
    console.warn("Could not move invalid history aside", error)
    return undefined
  }
}

export function dreamBudget({
  createNodeGitExec,
  createLockRecord,
  reflectionSchedulerLockPath,
  withLock,
  writeJsonAtomic,
  historyPath,
  historyStat,
  isDreamBudgetMiss,
  isDreamBudgetPath,
  treeId,
}: DreamBudgetIO) {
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
    if (before.isFile() && before.size > MAX_HISTORY_BYTES) return moveInvalidHistory(path)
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
      return moveInvalidHistory(path)
    }
    const unique = new Map<string, DreamBudgetMiss>()
    for (const item of raw) {
      if (!isDreamBudgetMiss(item)) continue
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

  async function pressureMissed(paths: MemoryIdentityPaths): Promise<boolean> {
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
  async function recordDreamBudgetMiss(
    paths: MemoryIdentityPaths,
    revision: string,
    validatedTip: string,
    result: Omit<DreamBudgetMiss, "systemTree" | "shown">,
  ): Promise<boolean> {
    const tree = await systemTree(paths.repo, revision)
    if (!tree || tree !== (await systemTree(paths.repo, validatedTip))) return false
    await updateHistory(paths, async (records) => {
      const previous = records.find((miss) => miss.systemTree === tree)
      const files = result.files.filter((file) => isDreamBudgetPath(file.path))
      const miss: DreamBudgetMiss = { ...result, files, systemTree: tree, shown: previous?.shown }
      if (!isDreamBudgetMiss(miss)) throw new Error("Invalid dream budget miss")
      return [...records.filter((item) => item !== previous).slice(-7), miss]
    })
    return true
  }

  async function deliverDreamBudgetMiss(paths: MemoryIdentityPaths, append: AppendDreamBudgetMiss) {
    const path = historyPath(paths)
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
        if (append(miss) === false) return
        delivered.add(miss.systemTree)
        unpersisted.set(path, delivered)
      }
      return records
    })
  }

  return { pressureMissed, recordDreamBudgetMiss, deliverDreamBudgetMiss }
}
