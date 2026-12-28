import type { AttachedTask, AttachedTaskSettlement } from "./scheduler-context"

export type SettlementWake =
  | { readonly kind: "settled"; readonly settled: AttachedTaskSettlement }
  | { readonly kind: "changed" }
  | { readonly kind: "started" }
  | { readonly kind: "residency" }
  | { readonly kind: "cancelled" }

// What one wait listens to besides the run's own settlements, which every wait takes first. Every
// signal is recorded until a wait listening for it takes it, so two that land together are both delivered.
export type SettlementListen = {
  // A settlement change: a child attached, a foreign commit, an infrastructure retry came due.
  readonly changed?: boolean
  // An admission start returned.
  readonly started?: boolean
  // The session's residency wake for this pass; it counts once it fired, even before the wait.
  readonly residency?: Promise<void>
  readonly cancelled?: boolean
}

/**
 * The run's one waiting primitive (#16582). Each attached child's settlement is subscribed exactly
 * once, when it is attached, and queued here; cancellation, a start returning, a settlement change and
 * the residency wake are recorded once each. A wait takes the next item or parks on one fresh deferred
 * of its own, so nothing that outlives a wait ever holds a reaction for it. An own settlement is always
 * taken before a wake: when a child settles, its residency wake fires in the same tick, and the fold
 * must win so the dependents it unblocks join the next admission batch. `cancel` closes the mailbox:
 * a retired scheduler's children live on, and what they settle afterwards is dropped, never kept.
 */
export type SettlementMailbox = {
  readonly attach: (task: AttachedTask, settled: Promise<AttachedTaskSettlement>) => void
  readonly next: (listen: SettlementListen) => Promise<SettlementWake>
  readonly wakeOrCancelled: (event: Promise<unknown>) => Promise<boolean>
  readonly changed: () => void
  readonly started: () => void
  readonly cancel: () => void
}

type Parked = { readonly listen: SettlementListen; readonly wake: () => void }

export function createSettlementMailbox(isAttached: (task: AttachedTask) => boolean): SettlementMailbox {
  const queue: { readonly task: AttachedTask; readonly settled: AttachedTaskSettlement }[] = []
  const cancelWaiters = new Set<() => void>()
  const parked = new Set<Parked>()
  let changed = false
  let started = false
  let cancelled = false
  let residency: { readonly signal: Promise<void>; fired: boolean } | undefined

  const poke = (wakes: (listen: SettlementListen) => boolean = () => true): void => {
    for (const waiting of [...parked]) {
      if (!wakes(waiting.listen)) continue
      parked.delete(waiting)
      waiting.wake()
    }
  }
  const watchResidency = (signal: Promise<void>): void => {
    if (residency?.signal === signal) return
    const watched = { signal, fired: false }
    residency = watched
    void signal.then(() => {
      watched.fired = true
      if (residency === watched) poke((listen) => listen.residency === signal)
    })
  }
  const take = (listen: SettlementListen): SettlementWake | undefined => {
    for (let entry = queue.shift(); entry !== undefined; entry = queue.shift()) {
      if (isAttached(entry.task)) return { kind: "settled", settled: entry.settled }
    }
    if (listen.cancelled === true && cancelled) return { kind: "cancelled" }
    if (listen.started === true && started) {
      started = false
      return { kind: "started" }
    }
    if (listen.residency !== undefined && residency?.signal === listen.residency && residency.fired) {
      return { kind: "residency" }
    }
    if (listen.changed === true && changed) {
      changed = false
      return { kind: "changed" }
    }
    return undefined
  }

  return {
    attach: (task, settled) => {
      if (cancelled) return
      void settled.then((settlement) => {
        if (cancelled || !isAttached(task)) return
        queue.push({ task, settled: settlement })
        poke()
      })
    },
    next: async (listen) => {
      if (listen.residency !== undefined) watchResidency(listen.residency)
      for (;;) {
        const wake = take(listen)
        if (wake !== undefined) return wake
        const signal = Promise.withResolvers<void>()
        parked.add({ listen, wake: signal.resolve })
        await signal.promise
      }
    },
    wakeOrCancelled: (event) => {
      if (cancelled) return Promise.resolve(false)
      const outcome = Promise.withResolvers<boolean>()
      const onCancel = (): void => outcome.resolve(false)
      cancelWaiters.add(onCancel)
      void event.then(() => outcome.resolve(true))
      return outcome.promise.finally(() => cancelWaiters.delete(onCancel))
    },
    changed: () => {
      changed = true
      poke((listen) => listen.changed === true)
    },
    started: () => {
      started = true
      poke((listen) => listen.started === true)
    },
    cancel: () => {
      cancelled = true
      queue.length = 0
      for (const onCancel of [...cancelWaiters]) onCancel()
      poke((listen) => listen.cancelled === true)
    },
  }
}
