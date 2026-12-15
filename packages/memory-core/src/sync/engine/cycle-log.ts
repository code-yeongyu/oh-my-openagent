// One content-free log line per completed sync cycle (#13740), so a device's log tells an idle engine from a stuck
// one: a cycle that moved anything logs its counts, and a run of idle cycles logs its first cycle and then every
// IDLE_LOG_EVERY-th, so a polling device stays visible without one line per poll. Counts only: never a key, a path
// or content.

import type { CycleReport } from "./engine-types"
import type { SyncLog } from "./ports"

/** How many consecutive idle cycles pass between two idle lines (10 minutes of 10 s polls). */
export const IDLE_LOG_EVERY = 60

export class CycleLog {
  private idle = 0

  constructor(private readonly log: SyncLog | undefined) {}

  /** Logs `report` and hands it back; a logger that throws never reaches the engine. */
  completed(report: CycleReport): CycleReport {
    const { applied, refused, rejectedItems, pushed, held } = report
    const active = applied > 0 || pushed || refused > 0 || rejectedItems > 0
    this.idle = active ? 0 : this.idle + 1
    try {
      if (active)
        this.log?.(
          `sync.cycle applied=${applied} pushed=${pushed ? 1 : 0} refused=${refused} rejected=${rejectedItems} held=${held.length}`,
        )
      else if (this.idle === 1 || this.idle % IDLE_LOG_EVERY === 0)
        this.log?.(`sync.cycle idle cycles=${this.idle} held=${held.length}`)
    } catch {
      // A logger that throws has no channel left to report on; the cycle already succeeded.
    }
    return report
  }
}
