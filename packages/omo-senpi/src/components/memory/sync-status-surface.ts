// What the TUI tells a person about memory sync (#10637): the footer shows ` sync blocked` while a
// failure is shown (status.ts), and one notice says why and what to do when it starts or changes
// kind, then one more when sync recovers. The engine reports transitions only, so a cycle that
// keeps failing the same way never repeats the notice.

import type { EngineStatus, SyncFailure } from "@oh-my-opencode/memory-core/sync-engine"

import type { SyncConfigInvalidStatus, SyncUnavailableStatus } from "./sync-runner"

// The runner also reports an invalid sync configuration (#10860); like "unavailable" it is not a failing cycle,
// so the footer and the notice treat it the same way (the runner already logs why sync is off).
export type SyncStatusReader = (
  repo: string,
) => Promise<EngineStatus | SyncUnavailableStatus | SyncConfigInvalidStatus | null>

export interface SyncNoticeUi {
  notify(message: string, level: "info" | "warning" | "error"): void
}

export interface SyncStatusNotifier {
  changed(repo: string, ui: SyncNoticeUi | undefined): Promise<void>
}

export const SYNC_RECOVERED_NOTICE = "Memory sync is working again."
/** How a notice opens: blocked for a failing cycle, holding back for files too large to sync (#12284) while all else syncs. */
export const SYNC_BLOCKED_NOTICE_PREFIX = "Memory sync is blocked."
export const SYNC_HELD_NOTICE_PREFIX = "Memory sync is holding back a file."

/**
 * What a status asks the person about: a failing cycle (it blocks sync), or files held out of the push (#12392),
 * on their own or while a refused entry pauses sync (they hold only those files).
 */
export function shownSyncFailure(
  status: Awaited<ReturnType<SyncStatusReader>> | undefined,
): { readonly failure: SyncFailure; readonly held: boolean } | undefined {
  if (status?.kind === "failing") return { failure: status.failure, held: false }
  if (status?.kind === "held") return { failure: status.held.failure, held: true }
  if (status?.kind === "paused" && status.held !== undefined) return { failure: status.held.failure, held: true }
  return undefined
}

export function createSyncStatusNotifier(read: SyncStatusReader): SyncStatusNotifier {
  const announced = new Map<string, string>()
  // One transition at a time per repo: the read and the cause note both await, and two transitions in
  // flight could pass the announced check together or finish out of order and keep an older state.
  const queues = new Map<string, Promise<void>>()
  const serialized = (repo: string, work: () => Promise<void>): Promise<void> => {
    const previous = queues.get(repo) ?? Promise.resolve()
    const task = previous.catch(() => undefined).then(work)
    queues.set(repo, task)
    return task.finally(() => {
      if (queues.get(repo) === task) queues.delete(repo)
    })
  }
  return {
    async changed(repo, ui) {
      await serialized(repo, async () => {
        // A failed read says nothing about sync, so it changes no notice; the next change reads again.
        const status = await read(repo).catch(() => undefined)
        if (status === undefined) return
        const shown =
          status?.kind === "frozen"
            ? { failure: (await import("#omo-memory-sync-runtime")).freezeFailure(status), held: false }
            : shownSyncFailure(status)
        const previous = announced.get(repo)
        if (shown === undefined) {
          announced.delete(repo)
          // A repo with no engine (sync turned off on this device, #14093) has no status: it did not recover.
          if (previous !== undefined && status !== null) ui?.notify(SYNC_RECOVERED_NOTICE, "info")
          return
        }
        const { failure } = shown
        const key = `${failure.kind}\n${failure.action}`
        // Background transitions must not consume a notice the person has never seen.
        if (previous === key || ui === undefined) return
        const prefix = shown.held ? SYNC_HELD_NOTICE_PREFIX : SYNC_BLOCKED_NOTICE_PREFIX
        // A cause exists only while the engine runs, so its words ship in the sync sidecar with it (#13635).
        const cause =
          "cause" in failure ? ` ${(await import("#omo-memory-sync-runtime")).causeNote(failure.cause)}` : ""
        ui.notify(`${prefix} ${failure.reason} ${failure.action}${cause}`, "warning")
        announced.set(repo, key)
      })
    },
  }
}

export interface SyncStatusChange {
  readonly repo: string
  /** Whether the repo belongs to the active session; only that session's footer and notices show it. */
  readonly isActiveRepo: boolean
  readonly notifier: SyncStatusNotifier | undefined
  readonly ui: SyncNoticeUi | undefined
  readonly refreshFooter: () => void
  readonly pushRpc: () => Promise<void>
}

/** One engine status change, delivered to the notice, the footer and the desktop snapshot. A repo that is not
 * the active session's still feeds the notifier (with no UI), so its notice state follows every transition. */
export async function deliverSyncStatusChange(change: SyncStatusChange): Promise<void> {
  if (!change.isActiveRepo) {
    await change.notifier?.changed(change.repo, undefined)
    return
  }
  await change.notifier?.changed(change.repo, change.ui)
  change.refreshFooter()
  await change.pushRpc()
}
