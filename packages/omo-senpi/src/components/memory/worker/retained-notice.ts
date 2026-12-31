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

async function keptFolders(repo: string) {
  let root = join(repo, ".git", "omo-kept")
  try {
    root = join(resolveCommonGitDir(repo), "omo-kept")
    const entries = await readdir(root, { withFileTypes: true })
    root = realpathSync(root)
    const folders = entries.filter((entry) => entry.isDirectory()).map((entry) => join(root, entry.name))
    return { root, folders }
  } catch (error) {
    return { root, folders: [], error: missing(error) ? undefined : reason(error) }
  }
}

export async function keptFolderStatus(repo: string) {
  const { root, folders, error } = await keptFolders(repo)
  if (error) return [stripTerminalControls(`Cannot list ${root} (${error})`)]
  return [`Kept folders: ${folders.length}`, ...folders.sort().map((folder) => stripTerminalControls(folder))]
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

type Saved = { folder: string; version?: string; error?: string }
async function inspect(item: Awaited<ReturnType<typeof priority>>, repo: string): Promise<Saved | undefined> {
  const { folder, receipt, writable } = item
  try {
    const version = await retainedSnapshot(folder, repo)
    if (!version) return
    if (!writable) return { folder }
    if (receipt && (await readFile(receiptPath(folder), "utf8")) === version) return
    return { folder, version }
  } catch (error) {
    return { folder, error: reason(error) }
  }
}

async function show(ui: ReflectionCompletionUi, root: string, batch: Saved[]) {
  const list = batch.slice(0, 3).map(({ folder, error }) => (error ? `${folder} (${error})` : folder))
  if (batch.length > 3) list.push(`and ${batch.length - 3} more in ${root}`)
  try {
    await ui.notify(stripTerminalControls("Check saved memory copies in " + list.join(", ")), "warning")
  } catch {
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

export async function notifyRetainedCopies(repo: string, ui: ReflectionCompletionUi, current: () => boolean) {
  const { root, folders, error } = await keptFolders(repo)
  if (error && current())
    ui.notify(stripTerminalControls(`Cannot check saved memory copies in ${root} (${error})`), "warning")
  if (!folders.length) return
  const queue: Awaited<ReturnType<typeof priority>>[] = []
  for (let i = 0; i < folders.length && current(); i += 64)
    queue.push(...(await Promise.all(folders.slice(i, i + 64).map(priority))))
  queue.sort((a, b) => Number(a.receipt) - Number(b.receipt) || b.time - a.time)
  // Let ready folders through even when a different read is slow.
  const ready = new Map<number, Saved>()
  const writes: Promise<void>[] = []
  let timer: ReturnType<typeof setTimeout> | undefined
  function flush() {
    clearTimeout(timer)
    timer = undefined
    if (!ready.size || !current()) return
    const batch = [...ready].sort(([a], [b]) => a - b).map(([, item]) => item)
    ready.clear()
    writes.push(show(ui, root, batch))
  }
  let next = 0
  async function reader() {
    while (current() && next < queue.length) {
      const index = next++
      const item = queue[index]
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
  await Promise.all(Array.from({ length: Math.min(16, queue.length) }, reader))
  flush()
  await Promise.all(writes)
}
