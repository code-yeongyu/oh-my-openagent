import type { WakeEvent, WakeEventKind } from "./types"

/**
 * Bounded sibling coalescing of Captain wakes. Non-urgent worker
 * completions/progress are held briefly so nearby finishes land in
 * one Captain turn. Failures, refusals, open Asks, archives, and
 * PR merges skip the hold and wake immediately.
 */
export const URGENT_WAKE_KINDS: ReadonlySet<WakeEventKind> = new Set([
  "failure",
  "refusal",
  "ask-open",
  "archive",
  "pr-merged",
])

export function isUrgentWake(kind: WakeEventKind): boolean {
  return URGENT_WAKE_KINDS.has(kind)
}

export class WakeCoalescer {
  readonly holdMs: number
  readonly now: () => number
  private held: WakeEvent[] = []
  private seen = new Set<string>()

  constructor(args: { readonly holdMs: number; readonly now?: () => number }) {
    this.holdMs = args.holdMs
    this.now = args.now ?? Date.now
  }

  /** Returns "immediate" when the Captain must wake now, otherwise the event is held. Duplicates dedupe. */
  enqueue(event: WakeEvent): "immediate" | "held" | "duplicate" {
    const key = `${event.threadId}:${event.kind}:${event.summary}`
    if (this.seen.has(key)) return "duplicate"
    this.seen.add(key)
    if (isUrgentWake(event.kind) || this.holdMs <= 0) {
      this.held = []
      return "immediate"
    }
    this.held.push(event)
    return "held"
  }

  flushDue(): WakeEvent[] {
    if (this.held.length === 0) return []
    const oldest = this.held[0]!.at
    if (this.now() - oldest < this.holdMs) return []
    const ready = this.held
    this.held = []
    return ready
  }

  flushAll(): WakeEvent[] {
    const ready = this.held
    this.held = []
    return ready
  }

  pendingCount(): number {
    return this.held.length
  }
}
