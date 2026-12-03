import type { ThreadToolResult } from "../contracts"

// Refusals answered before the call acted anywhere (#14323). The mark travels with the result object out of band, so the
// answer's fields stay what the caller reads, and a copy of the result carries no mark: it is then stored as before.
const beforeEffect = new WeakSet<object>()

/** Marks `result` as a refusal given before anything was sent or changed: its key's receipt is released, not settled. */
export function unacted<T extends ThreadToolResult>(result: T): T {
  beforeEffect.add(result)
  return result
}

export function isUnacted(result: ThreadToolResult): boolean {
  return beforeEffect.has(result)
}
