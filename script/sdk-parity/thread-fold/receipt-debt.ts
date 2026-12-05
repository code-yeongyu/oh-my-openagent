import { isDeepStrictEqual as same } from "node:util"
import type { BaselineEntry } from "../baseline"
import type { Row } from "../schema"

/** An outstanding connector obligation changes address, never disappears and never counts as a served read. */
export function receiptDebt(
  base: readonly BaselineEntry[],
  head: readonly BaselineEntry[],
  rows: readonly Row[],
): boolean {
  const before = base.find((r) => r.id === "threads.receipt"),
    after = head.find((r) => r.id === "threads.read"),
    read = rows.find((r) => r.id === "threads.read")
  return (
    !!before &&
    before.slice === "X1b" &&
    before.gap ===
      "A connector may read only its own retained receipt; that trusted sender identity is deferred to X1b (amendment 12)." &&
    same(after, { ...before, id: "threads.read" }) &&
    !base.some((r) => r.id === "threads.read") &&
    !head.some((r) => r.id === "threads.receipt") &&
    !rows.some((r) => r.id === "threads.receipt") &&
    read?.today === "partial" &&
    Object.hasOwn(read.input.properties, "delivery_id") &&
    read.tool.some((b) => b.name === "thread_read" && b.when.present.includes("delivery_id"))
  )
}
