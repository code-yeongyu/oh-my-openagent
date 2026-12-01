// The bound on a cycle's hold of the memory-write lock (#16063). Capture and apply run under that lock, which every
// memory tool write on the device needs, so a step that never finishes refused every memory write until the process
// died. Past LOCK_HOLD_MS the hold gives up: the step is fenced (each store, repo and journal call it makes after that
// throws, so nothing it does lands once the lock is gone), the cycle fails with a typed timeout naming the stalled
// stage, and the writer lock's own release runs as for any other failure. The abandoned step keeps running until its
// next fenced call; the engine starts no cycle beside it and retries once it settles. A process that dies mid-hold
// leaves a lock record naming a dead pid, which the lock layer reclaims on its dead-owner proof.

import type { EngineDeps } from "./engine-deps"
import type { SyncStage } from "./failure-cause"
import type { SyncJournal } from "./journal"

/** How long one cycle may hold the memory-write lock for one capture-and-apply (or resume) step. */
export const LOCK_HOLD_MS = 5 * 60_000

export class SyncLockHoldTimeoutError extends Error {
  override readonly name = "SyncLockHoldTimeoutError"
  readonly code = "memory_write_lock_hold_timeout"

  constructor(
    /** The step that was running when the hold ran out. */
    readonly stage: SyncStage,
    /** When the stalled step took the lock, on the engine clock. */
    readonly since: number,
    readonly heldMs: number,
    /** Items waiting in the journal (pending outgoing ops and verified incoming items); null when it was unreadable. */
    readonly items: number | null,
  ) {
    super(
      `memory sync ${stage} held the memory-write lock for ${heldMs} ms without finishing (items=${items ?? "unknown"}); the lock was released and the step abandoned`,
    )
  }
}

interface Hold {
  readonly deps: EngineDeps
  readonly journal: SyncJournal
  /** The step the work is in, read when the bound runs out. */
  readonly stage: () => SyncStage
  /** Called once when the bound runs out; `settled` resolves when the abandoned work ends, however it ends. */
  readonly abandoned: (error: SyncLockHoldTimeoutError, settled: Promise<void>) => void
}

/** `target` with every method throwing the signal's reason once it aborted. */
function fenced<T extends object>(target: T, signal: AbortSignal): T {
  return new Proxy(target, {
    get(object, property) {
      const value: unknown = Reflect.get(object, property, object)
      if (typeof value !== "function") return value
      return (...args: unknown[]) => {
        signal.throwIfAborted()
        return Reflect.apply(value, object, args)
      }
    },
  })
}

const fencedDeps = (deps: EngineDeps, signal: AbortSignal): EngineDeps => ({
  ...deps,
  store: fenced(deps.store, signal),
  repo: fenced(deps.repo, signal),
  fault: (point) => {
    signal.throwIfAborted()
    deps.fault?.(point)
  },
})

/** What the journal holds waiting to sync, for the timeout's diagnostics; null when it cannot be read. */
async function waitingItems(journal: SyncJournal): Promise<number | null> {
  try {
    const pending = (await journal.pending()).items.length
    const incoming = (await journal.incoming())
      .filter((record) => record.stage === "verified")
      .reduce((sum, record) => sum + record.items.length, 0)
    return pending + incoming
  } catch {
    return null
  }
}

/**
 * Runs `work` (already under the writer lock) for at most LOCK_HOLD_MS on the engine clock. The work gets fenced deps
 * and journal; when the bound runs out it is abandoned and the returned promise rejects with SyncLockHoldTimeoutError,
 * which the caller's writer lock releases on like any other failure.
 */
export function holdBounded<T>(hold: Hold, work: (deps: EngineDeps, journal: SyncJournal) => Promise<T>): Promise<T> {
  const { deps, journal } = hold
  const since = deps.clock.now()
  const fence = new AbortController()
  const run = work(fencedDeps(deps, fence.signal), fenced(journal, fence.signal))
  return new Promise<T>((resolve, reject) => {
    let settled = false
    const cancel = deps.clock.after(
      LOCK_HOLD_MS,
      () => {
        const stage = hold.stage()
        // Counted while the lock is still held: work that finishes meanwhile keeps its result.
        void waitingItems(journal).then((items) => {
          if (settled) return
          settled = true
          const error = new SyncLockHoldTimeoutError(stage, since, LOCK_HOLD_MS, items)
          fence.abort(error)
          hold.abandoned(
            error,
            run.then(
              () => undefined,
              () => undefined,
            ),
          )
          reject(error)
        })
      },
      "deadline",
    )
    run.then(
      (value) => {
        if (settled) return
        settled = true
        cancel()
        resolve(value)
      },
      (error: unknown) => {
        if (settled) return
        settled = true
        cancel()
        reject(error)
      },
    )
  })
}
