import type { DropReason } from "./otlp-spool-dir"

const DROP_REASONS: readonly DropReason[] = ["evicted", "expired", "rejected", "corrupt", "write_failed"]

/** Spool records lost per reason, reported once at the next flush, and the total lost since the last 2xx. */
export class DropCounter {
  readonly #unreported = new Map<DropReason, number>()
  #sinceAccepted = 0

  add(reason: DropReason, records: number): void {
    this.#sinceAccepted += records
    this.#unreported.set(reason, (this.#unreported.get(reason) ?? 0) + records)
  }

  accepted(): void {
    this.#sinceAccepted = 0
  }

  sinceAccepted(): number {
    return this.#sinceAccepted
  }

  drain(report: (reason: DropReason, count: number) => void): void {
    for (const reason of DROP_REASONS) {
      const count = this.#unreported.get(reason) ?? 0
      if (count === 0) continue
      this.#unreported.set(reason, 0)
      report(reason, count)
    }
  }
}
