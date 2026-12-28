/** A pending item as the batch split sees it: its key and its ops' plaintext size. */
export interface SizedItem {
  readonly key: string
  readonly bytes: number
}

/**
 * How a batch is measured: the plaintext bound a receiver enforces and what one item takes of it,
 * its ops inside the record framing the sealer wraps them in (#12306). Both come from the Sealer
 * port (held.ts `batchBudget`), so the engine never reads the wire format itself (#13676). The
 * sealer adds no record besides the items' own, so a batch's payload is exactly the sum of costs.
 */
export interface BatchBudget {
  readonly limit: number
  cost(item: SizedItem): number
}

export interface PushPlan<T extends SizedItem> {
  readonly batches: readonly (readonly T[])[]
  /** Pending items left out of every batch, in capture order; they stay pending. */
  readonly held: readonly T[]
}

/**
 * Splits pending items between items, in capture order, so no batch's payload exceeds the budget's
 * limit. An item that alone exceeds the bound is never sliced, truncated or sent: it is held back
 * whole, and so is every later op of its key, which builds on it (#12284). Every other item is
 * still batched, so one oversized item never stops the rest of the device's changes. `withheld` keys
 * (ops this device must not send) are held the same way, from their first op on.
 */
export function planBatches<T extends SizedItem>(
  items: readonly T[],
  budget: BatchBudget,
  withheld: ReadonlySet<string> = new Set(),
): PushPlan<T> {
  const batches: T[][] = []
  const held: T[] = []
  const heldKeys = new Set<string>(withheld)
  let current: T[] = []
  let size = 0
  for (const item of items) {
    const bytes = budget.cost(item)
    if (bytes > budget.limit || heldKeys.has(item.key)) {
      heldKeys.add(item.key)
      held.push(item)
      continue
    }
    if (current.length > 0 && size + bytes > budget.limit) {
      batches.push(current)
      current = []
      size = 0
    }
    current.push(item)
    size += bytes
  }
  if (current.length > 0) batches.push(current)
  return { batches, held }
}
