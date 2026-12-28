// What an engine's status shows ahead of its journal (#10637, #12280): a failure once it crosses its
// visibility threshold, cleared only by a successful cycle, else a service freeze. Each change is a
// key the engine compares to announce transitions only.

import { describeSyncFailure, isFailureShown, type SyncFailure } from "./failure"
import { type SyncStage, warningKey } from "./failure-cause"
import type { Frozen } from "./push-cycle"

interface Failing {
  readonly failure: SyncFailure
  readonly since: number
  readonly attempts: number
}

/**
 * What makes a failure the same one: its kind and the action a person is told to take (a stranded lock at
 * another path is a new failure, #11759). A repeat keeps its since and counts up; a new one starts over.
 */
export const failureKey = (failure: SyncFailure): string => `${failure.kind}\n${failure.action}`

export type TrackedStatus =
  | { readonly kind: "failing"; readonly failure: SyncFailure; readonly since: number; readonly attempts: number }
  | ({ readonly kind: "frozen" } & Frozen)

export class StatusTracker {
  private failing: Failing | null = null
  /** The failure a UI shows: set once a failure crosses its visibility threshold, cleared only by a successful cycle. */
  private shown: Failing | null = null
  /** The warning key of the cycle that last warned: its cause chain changing is a change too (#13689, #13694). */
  private warned: string | null = null
  frozen: Frozen | null = null

  constructor(private readonly now: () => number) {}

  /**
   * Failing outranks frozen: while no cycle completes nothing moves at all. Null: the journal decides. Each
   * call returns its own copy, so a caller that changes what it got cannot change what the engine shows next.
   */
  tracked(): TrackedStatus | null {
    if (this.shown !== null) return { kind: "failing", ...this.shown, failure: structuredClone(this.shown.failure) }
    return this.frozen === null ? null : { kind: "frozen", ...this.frozen }
  }

  /** The shown failure's kind and action (a new stranded lock path is a change too), else the freeze. */
  key(): string | null {
    if (this.shown !== null) return failureKey(this.shown.failure)
    return this.frozen === null ? null : `frozen\n${this.frozen.reason}`
  }

  /** Whether the failure a UI shows is the unreachable service: the engine's own word for "this device is offline". */
  offline(): boolean {
    return this.shown?.failure.kind === "offline"
  }

  /** Whether the latest cycle was refused by the service's client floor: the engine starts no cycle but a slow recheck then. */
  updateRequired(): boolean {
    return this.failing?.failure.kind === "client_update_required"
  }

  /** Whether the service refused the latest cycle (#14150), shown or not. */
  serviceRefused(): boolean {
    return this.failing?.failure.kind === "service_refused"
  }

  succeeded(): void {
    this.failing = null
    this.shown = null
    this.warned = null
  }

  /** Records a failed cycle; true when the shown failure or its cause appeared or changed (#13635), the only time it is worth a warning. */
  failed(error: unknown, stage: SyncStage): boolean {
    const failure = describeSyncFailure(error, stage)
    const previous = this.failing
    const failing =
      previous !== null && failureKey(previous.failure) === failureKey(failure)
        ? { failure, since: previous.since, attempts: previous.attempts + 1 }
        : { failure, since: this.now(), attempts: 1 }
    this.failing = failing
    // A failure below its threshold (an offline blip) never replaces or clears what is shown: only a
    // successful cycle clears a shown failure.
    if (!isFailureShown(failing.failure.kind, failing.attempts)) return false
    const shown = this.shown
    const same = shown !== null && failureKey(shown.failure) === failureKey(failure)
    this.shown = same ? { failure, since: shown.since, attempts: shown.attempts + 1 } : failing
    const key = warningKey(error, stage)
    const warn = !same || key !== this.warned
    this.warned = key
    return warn
  }
}
