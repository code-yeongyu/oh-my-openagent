import { join } from "node:path"

import { keptNotesFolder, resolveCommonGitDir } from "@oh-my-opencode/memory-core"
import { existsSync, lstatSync, readdir, realpathSync } from "@oh-my-opencode/memory-core/fs"

import type { ReflectionCompletionRecord, ReflectionLiveSession } from "./completion-contracts"

export type Notice = Pick<ReflectionCompletionRecord, "identity" | "runId" | "retainedFolder" | "delivery">

export function retainedNotesFolder(repo: string, runId: string) {
  const folder = join(resolveCommonGitDir(repo), keptNotesFolder(runId).slice(".git/".length))
  return existsSync(folder) && lstatSync(folder).isDirectory() ? realpathSync(folder) : undefined
}

export async function deliverRetainedNotice(live: ReflectionLiveSession, notice: Notice) {
  const context = live.identityContext
  if (context?.oneShot || !live.retainedSession) return undefined
  const folder = context && retainedNotesFolder(context.identityPaths.repo, notice.runId)
  const { deliverCopyNotice } = await import("#omo-memory-commands-runtime")
  return deliverCopyNotice(live, folder ? { ...notice, retainedFolder: folder } : notice, folder)
}

export async function recoverRetainedNotices(
  live: ReflectionLiveSession,
  pending: readonly ReflectionCompletionRecord[],
  problems: ReadonlyMap<string, string> = new Map(),
) {
  const context = live.identityContext
  if (!context || context.oneShot || !live.retainedSession) return
  const root = join(resolveCommonGitDir(context.identityPaths.repo), "omo-kept")
  if (!existsSync(root) || !lstatSync(root).isDirectory()) return
  const known = new Set(pending.filter((record) => record.retainedFolder).map((record) => record.runId))
  // A name in the old +notified index cannot identify a replacement folder.
  const runs = (await readdir(root, { withFileTypes: true }))
    .filter((run) => run.isDirectory() && !known.has(run.name))
    .map((run) => run.name)
  if (!runs.length) return

  async function scan() {
    const { scanRetainedCopies } = await import("#omo-memory-commands-runtime")
    await scanRetainedCopies(live, realpathSync(root), runs, problems)
  }
  // A late write through an open descriptor can change even an old, identical copy.
  // Recheck these on every start, but never make startup wait for a backlog.
  if (runs.length <= 8) return scan()
  const task = new Promise<void>((resolve) => setImmediate(resolve)).then(scan).catch((error) => {
    live.logger?.warn("Retained notice scan failed", { error: String(error) })
  })
  live.trackNoticeScan?.(task)
}
