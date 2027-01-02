import { join } from "node:path"
import { resolveCommonGitDir } from "@oh-my-opencode/memory-core"
import { lstat, readFile, readdir, realpathSync } from "@oh-my-opencode/memory-core/fs"
import { stripTerminalControls } from "@oh-my-opencode/senpi-task/renderer-text"
import type { ReflectionCompletionUi } from "./completion-contracts"
import { missing, retainedSnapshot } from "./retained-snapshot"
import { writeRunTextAtomic } from "./run-artifacts"

function reason(error: unknown) {
  return error instanceof Error && "code" in error ? String(error.code) : "unreadable"
}

const unclear = "symbolic link is unclear, please look"

async function keptFolders(repo: string) {
  let root = join(repo, ".git", "omo-kept")
  try {
    root = join(resolveCommonGitDir(repo), "omo-kept")
    if ((await lstat(root)).isSymbolicLink()) return { root, folders: [], error: unclear }
    const entries = await readdir(root, { withFileTypes: true })
    root = realpathSync(root)
    const folders = entries.filter((entry) => entry.isDirectory()).map((entry) => join(root, entry.name))
    const links = entries.filter((entry) => entry.isSymbolicLink()).map((entry) => join(root, entry.name))
    return { root, folders, links }
  } catch (error) {
    return { root, folders: [], error: missing(error) ? undefined : reason(error) }
  }
}

export async function keptFolderStatus(repo: string) {
  const { root, folders, links = [], error } = await keptFolders(repo)
  if (error) return [stripTerminalControls(`Cannot list ${root} (${error})`)]
  const paths = [...folders, ...links.map((path) => path + " (" + unclear + ")")]
  return [`Kept folders: ${paths.length}`, ...paths.sort().map((folder) => stripTerminalControls(folder))]
}

const receiptPath = (folder: string) => join(folder, "notified.json")
async function priority(folder: string) {
  const [dir, receipt] = await Promise.all([
    lstat(folder).catch(() => undefined),
    lstat(receiptPath(folder)).catch(() => undefined),
  ])
  return {
    folder,
    time: dir?.mtimeMs ?? 0,
    receipt: receipt?.isFile() ?? false,
    writable: !!(dir && dir.mode & 0o222 && (!receipt || (receipt.isFile() && receipt.mode & 0o222))),
  }
}

type Saved = { folder: string; version?: string; changes?: string[]; error?: string }
async function inspect(item: Awaited<ReturnType<typeof priority>>, repo: string): Promise<Saved | undefined> {
  const { folder, receipt, writable } = item
  try {
    const snapshot = await retainedSnapshot(folder, repo)
    if (!snapshot) return
    const { version, changes } = snapshot
    if (!writable) return { folder, changes }
    if (receipt && (await readFile(receiptPath(folder), "utf8")) === version) return
    return { folder, version, changes }
  } catch (error) {
    return { folder, error: reason(error) }
  }
}

// RPC clients may ignore notify. Share only an in-memory reminder across engine sessions and reloads.
const rpcKey = Symbol.for("omo.memory.retained-rpc")
const rpcId = ({ folder, version, changes }: Saved) => version ?? JSON.stringify([folder, changes])
const rpcShown = ((globalThis as { [rpcKey]?: Set<string> })[rpcKey] ??= new Set<string>())

async function show(ui: ReflectionCompletionUi, root: string, batch: Saved[], terminal: boolean) {
  if (!terminal) batch = batch.filter((item) => !rpcShown.has(rpcId(item)))
  if (!batch.length) return
  const list = batch.flatMap((item) => item.changes ?? [])
  const other = batch.filter((item) => !item.changes?.length)
  for (const { folder, error } of other.slice(0, 3))
    list.push(error ? folder + " (" + error + ")" : "Check saved memory copies in " + folder)
  if (other.length > 3) list.push("and " + (other.length - 3) + " more in " + root)
  try {
    const shown = ui.notify(stripTerminalControls(list.join("\n")), "warning")
    if (!terminal) for (const item of batch) rpcShown.add(rpcId(item))
    await shown
    if (!terminal) return
  } catch {
    if (!terminal) for (const item of batch) rpcShown.delete(rpcId(item))
    return
  }
  // A crash or a failed write can repeat the notice. Neither can hide a save.
  for (let start = 0; start < batch.length; start += 32) {
    await Promise.allSettled(
      batch
        .slice(start, start + 32)
        .map(({ folder, version }) => (version ? writeRunTextAtomic(receiptPath(folder), version) : undefined)),
    )
  }
}

export async function notifyRetainedCopies(
  repo: string,
  ui: ReflectionCompletionUi,
  current: () => boolean,
  terminal = false,
) {
  const { root, folders, links = [], error } = await keptFolders(repo)
  const ready = new Map<number, Saved>()
  if (error) ready.set(-1, { folder: root, error })
  links.forEach((folder, i) => ready.set(i - links.length, { folder, error: unclear }))
  const queue: Awaited<ReturnType<typeof priority>>[] = []
  const pending = new Set<ReturnType<typeof priority>>()
  let index = 0
  async function collect() {
    while (current() && index < folders.length) {
      const folder = folders[index++]
      if (!folder) break
      const job = priority(folder)
      pending.add(job)
      queue.push(await job)
      pending.delete(job)
    }
  }
  // Once every folder has a lookup, let readers start even if some lookups are still outstanding.
  const lookups = Array.from({ length: Math.min(64, folders.length) }, collect)
  if (folders.length > lookups.length) await Promise.race(lookups)
  const stalled = Promise.withResolvers<void>()
  const deadline = setTimeout(stalled.resolve, 50)
  await Promise.race([Promise.all(lookups), stalled.promise])
  clearTimeout(deadline)
  queue.sort((a, b) => Number(a.receipt) - Number(b.receipt) || b.time - a.time)
  const work = [...queue, ...pending]
  const writes: Promise<void>[] = []
  let timer: ReturnType<typeof setTimeout> | undefined
  function flush() {
    clearTimeout(timer)
    timer = undefined
    if (!ready.size || !current()) return
    const batch = [...ready].sort(([a], [b]) => a - b).map(([, item]) => item)
    ready.clear()
    writes.push(show(ui, root, batch, terminal))
  }
  if (ready.size) timer = setTimeout(flush, 50)
  let next = 0
  async function reader() {
    while (current() && next < work.length) {
      const index = next++
      const item = await work[index]
      if (!item) break
      const saved = await inspect(item, repo)
      if (!saved) continue
      ready.set(index, saved)
      // Send the first group promptly. Coalesce the rest until the scan ends or stalls.
      if (writes.length) {
        clearTimeout(timer)
        timer = undefined
      }
      timer ??= setTimeout(flush, 50)
    }
  }
  await Promise.all(Array.from({ length: Math.min(16, work.length) }, reader))
  flush()
  await Promise.all(writes)
}
