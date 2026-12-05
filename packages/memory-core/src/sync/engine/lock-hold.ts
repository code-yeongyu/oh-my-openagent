// The bound on a cycle's hold of the memory-write lock (#16063). Capture and apply run under that lock, which every
// memory tool write on the device needs, so a step that never finished refused every memory write until the process
// died. The step now stalls when it makes no progress (no store, repo or journal call completes) for LOCK_IDLE_MS, or
// when it is still running after LOCK_HOLD_MAX_MS even while progressing (a livelock); a large apply that keeps
// progressing is never cut short before that ceiling, and a cut one resumes from its journaled renders.
//
// On a stall the step is aborted: its git child is killed (hold-signal.ts), and every later store, repo, journal
// or outbox call it makes throws. The lock is released only once the step has settled, so a call already in flight
// (a file write, a git command) lands under the lock and never beside the next memory write. A step that settles
// within RELEASE_GRACE_MS (longer than git's own kill grace) fails the cycle with SyncLockHoldTimeoutError and the
// lock goes back. One that has not settled by then is never released under it (a late write could still land): the
// cycle fails with the error marked `unsettled`, the status says so, and the lock stays held until the step settles
// or the process exits (its record then names a dead pid, which the next writer reclaims). The engine starts no cycle
// until the step settles.
//
// Not fenced: plain fs calls the step makes between fenced calls (each follows a fenced call that refuses after the
// abort), the sealer and verifier (pure, no IO), and the transport (never called under the lock). A process that dies
// mid-hold leaves a lock record naming a dead pid, which the lock layer reclaims on its dead-owner proof.

import type { EngineDeps } from "./engine-deps"
import type { SyncStage } from "./failure-cause"
import { holdSignal } from "./hold-signal"
import type { SyncJournal } from "./journal"

/** A locked step that completes no store, repo or journal call for this long is stalled. */
export const LOCK_IDLE_MS = 2 * 60_000
/** A locked step still running this long is stalled even while it progresses. */
export const LOCK_HOLD_MAX_MS = 15 * 60_000
/** After a stall, how long the lock stays held for the aborted step to settle (git's kill grace is 10 s). */
export const RELEASE_GRACE_MS = 15_000
/** How long the timeout's item count may read the journal once the step settled or the grace passed. */
const ITEMS_READ_MS = 5_000

export class SyncLockHoldTimeoutError extends Error {
  override readonly name = "SyncLockHoldTimeoutError"
  readonly code = "memory_write_lock_hold_timeout"

  constructor(
    /** The step that was running when it stalled. */
    readonly stage: SyncStage,
    /** When the stalled step took the lock, on the engine clock. */
    readonly since: number,
    /** How long it had held the lock when it was found stalled. */
    readonly heldMs: number,
    /** Why: no progress for LOCK_IDLE_MS, or LOCK_HOLD_MAX_MS reached. */
    readonly bound: "idle" | "ceiling",
    /** Items waiting in the journal (pending outgoing ops and verified incoming items); null when not read in time. */
    readonly items: number | null,
    /** The aborted step had not settled when the lock was given back. */
    readonly unsettled: boolean,
  ) {
    super(
      `memory sync ${stage} held the memory-write lock for ${heldMs} ms (${bound === "idle" ? "no progress" : "ceiling reached"}, items=${items ?? "unknown"}); the step was aborted${unsettled ? " and had not settled when the lock was released" : ""}`,
    )
  }
}

interface Hold {
  /** Its `lock` is the memory-write lock the work runs under. */
  readonly deps: EngineDeps
  readonly journal: SyncJournal
  /** The step the work is in, read when it stalls. */
  readonly stage: () => SyncStage
  /** Called once on a stall; `released` resolves once the aborted work ended and the lock was given back. */
  readonly abandoned: (error: SyncLockHoldTimeoutError, released: Promise<void>) => void
}

/** Class instances reached through a fenced object are fenced too; data (plain objects, arrays, bytes) passes as is. */
const isInstance = (value: unknown): value is object => {
  if (typeof value !== "object" || value === null || Array.isArray(value) || ArrayBuffer.isView(value)) return false
  if (value instanceof Promise) return false
  const proto: unknown = Object.getPrototypeOf(value)
  return proto !== null && proto !== Object.prototype
}

/** `target` with every method throwing the signal's reason once it aborted, and `progress` called as each completes. */
function fenced<T extends object>(target: T, signal: AbortSignal, progress: () => void): T {
  const guard = (value: unknown): unknown => (isInstance(value) ? fenced(value, signal, progress) : value)
  return new Proxy(target, {
    get(object, property) {
      const value: unknown = Reflect.get(object, property, object)
      if (typeof value !== "function") return guard(value)
      return (...args: unknown[]) => {
        signal.throwIfAborted()
        const out: unknown = Reflect.apply(value, object, args)
        if (!(out instanceof Promise)) {
          progress()
          return guard(out)
        }
        return out.then((resolved: unknown) => {
          progress()
          return guard(resolved)
        })
      }
    },
  })
}

function fencedDeps(deps: EngineDeps, signal: AbortSignal, progress: () => void): EngineDeps {
  return {
    ...deps,
    store: fenced(deps.store, signal, progress),
    repo: fenced(deps.repo, signal, progress),
    fault: (point) => {
      signal.throwIfAborted()
      progress()
      deps.fault?.(point)
    },
  }
}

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
 * Runs `work` under the memory-write lock over fenced deps and journal until it settles or stalls. On a stall the
 * returned promise rejects with SyncLockHoldTimeoutError once the aborted work settled (the lock is then released) or
 * RELEASE_GRACE_MS passed (the lock then stays held until the work settles).
 */
export function holdBounded<T>(hold: Hold, work: (deps: EngineDeps, journal: SyncJournal) => Promise<T>): Promise<T> {
  const unsettledStall = Promise.withResolvers<never>()
  const locked = hold.deps.lock.withLock(() =>
    runBounded(hold, work, (error) => {
      hold.abandoned(
        error,
        locked.then(
          () => undefined,
          () => undefined,
        ),
      )
      if (error.unsettled) unsettledStall.reject(error)
    }),
  )
  return Promise.race([locked, unsettledStall.promise])
}

function runBounded<T>(
  hold: Hold,
  work: (deps: EngineDeps, journal: SyncJournal) => Promise<T>,
  stalled: (error: SyncLockHoldTimeoutError) => void,
): Promise<T> {
  const { deps, journal } = hold
  const { clock } = deps
  const since = clock.now()
  let lastProgress = since
  const fence = new AbortController()
  const progress = () => {
    lastProgress = clock.now()
  }
  const run = holdSignal.run(fence.signal, () =>
    work(fencedDeps(deps, fence.signal, progress), fenced(journal, fence.signal, progress)),
  )
  const ended = run.then(
    () => undefined,
    () => undefined,
  )
  /** `promise`, or `fallback` once `ms` passes on the engine clock. */
  const within = <V>(promise: Promise<V>, ms: number, fallback: V): Promise<V> => {
    const late = Promise.withResolvers<V>()
    const cancel = clock.after(ms, () => late.resolve(fallback), "deadline")
    return Promise.race([promise, late.promise]).finally(cancel)
  }
  return new Promise<T>((resolve, reject) => {
    let done = false
    const timers: (() => void)[] = []
    const cancelAll = () => {
      for (const cancel of timers.splice(0)) cancel()
    }
    const stall = (bound: "idle" | "ceiling") => {
      if (done) return
      done = true
      cancelAll()
      const stage = hold.stage()
      const heldMs = clock.now() - since
      fence.abort(new Error(`memory sync ${stage} stalled under the memory-write lock`))
      // Read while the lock is still held; awaited only after the step settled or the grace passed, and bounded.
      const items = waitingItems(journal)
      void within(
        ended.then(() => false),
        RELEASE_GRACE_MS,
        true,
      ).then(async (unsettled) => {
        const counted = await within(items, ITEMS_READ_MS, null)
        const error = new SyncLockHoldTimeoutError(stage, since, heldMs, bound, counted, unsettled)
        stalled(error)
        // Rejecting releases the lock, so it waits for the work to end, however long that takes.
        void ended.then(() => reject(error))
      })
    }
    const watchIdle = (): void => {
      timers.push(
        clock.after(
          lastProgress + LOCK_IDLE_MS - clock.now(),
          () => {
            if (clock.now() - lastProgress >= LOCK_IDLE_MS) stall("idle")
            else watchIdle()
          },
          "deadline",
        ),
      )
    }
    watchIdle()
    timers.push(clock.after(LOCK_HOLD_MAX_MS, () => stall("ceiling"), "deadline"))
    run.then(
      (value) => {
        if (done) return
        done = true
        cancelAll()
        resolve(value)
      },
      (error: unknown) => {
        if (done) return
        done = true
        cancelAll()
        reject(error)
      },
    )
  })
}
