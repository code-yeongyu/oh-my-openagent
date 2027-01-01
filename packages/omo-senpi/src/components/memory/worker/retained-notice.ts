import { join } from "node:path"

import { keptNotesFolder, resolveCommonGitDir } from "@oh-my-opencode/memory-core"
import { existsSync, lstat, lstatSync, readFile, readdir, realpathSync } from "@oh-my-opencode/memory-core/fs"

import type { ReflectionCompletionRecord, ReflectionLiveSession } from "./completion-contracts"
import { readRunJson, writeRunJsonAtomic } from "./run-artifacts"

type Delivery = ReflectionCompletionRecord["delivery"]
type Notice = Pick<ReflectionCompletionRecord, "identity" | "runId" | "retainedFolder" | "delivery">

export function retainedNotesFolder(repo: string, runId: string) {
  const folder = join(resolveCommonGitDir(repo), keptNotesFolder(runId).slice(".git/".length))
  return existsSync(folder) && lstatSync(folder).isDirectory() ? realpathSync(folder) : undefined
}

// A completion can disappear before the next session. Keep the receipt with the copies,
// after checking the session itself and before acknowledging the completion.
export async function deliverRetainedNotice(
  live: ReflectionLiveSession,
  notice: Notice,
): Promise<Delivery | undefined> {
  const context = live.identityContext
  const session = live.retainedSession
  if (context?.oneShot || !session) return undefined
  const folder = context && retainedNotesFolder(context.identityPaths.repo, notice.runId)
  if (!folder) return (await session.confirm(live.api, notice)) ? notice.delivery : undefined
  const receipt = join(folder, "notified.json")
  return session.withClaim(join(folder, "notice.lock"), notice.runId, async () => {
    if (existsSync(receipt)) return readRunJson<Delivery>(receipt)
    if (!(await session.confirm(live.api, { ...notice, retainedFolder: folder }))) return undefined
    await writeRunJsonAtomic(receipt, notice.delivery)
    return notice.delivery
  })
}

async function differs(saved: string, current: string): Promise<boolean> {
  for (const entry of await readdir(saved, { withFileTypes: true })) {
    const copy = join(saved, entry.name)
    const path = join(current, entry.name)
    const stat = await lstat(path).catch(() => undefined)
    if (entry.isDirectory()) {
      if (!stat?.isDirectory() || (await differs(copy, path))) return true
    } else if (entry.isFile() && (!stat?.isFile() || !(await readFile(copy)).equals(await readFile(path)))) {
      return true
    }
  }
  return false
}

export async function recoverRetainedNotices(
  live: ReflectionLiveSession,
  pending: readonly ReflectionCompletionRecord[],
) {
  const context = live.identityContext
  if (!context || context.oneShot || !live.retainedSession) return
  const repo = context.identityPaths.repo
  const root = join(resolveCommonGitDir(repo), "omo-kept")
  if (!existsSync(root) || !lstatSync(root).isDirectory()) return
  for (const run of await readdir(root, { withFileTypes: true })) {
    if (!run.isDirectory() || pending.some((record) => record.retainedFolder && record.runId === run.name)) continue
    const folder = join(root, run.name)
    if (existsSync(join(folder, "notified.json"))) continue
    for (const attempt of await readdir(folder, { withFileTypes: true })) {
      if (!attempt.isDirectory() || !(await differs(join(folder, attempt.name), repo))) continue
      await deliverRetainedNotice(live, {
        identity: context.identity,
        runId: run.name,
        retainedFolder: folder,
        delivery: { status: "consumed", sessionId: live.sessionId, consumedAt: new Date().toISOString() },
      })
      break
    }
  }
}
