/** How many keys a surface keeps for recovering receipts whose admission reply was lost. */
export const RECEIPT_RECOVERY_MAX_KEYS = 4_096

/**
 * The keys a receipt instance may still have to recover (#14623 review round 2 H1). A key whose admission failed without
 * a reply may have left a committed `prepared` row (the store worker exited after the commit), which a retry would read
 * as `in_progress` forever; nothing ran for such a call, so a retry that finds that row while no call of the instance runs
 * the key takes it up. Each key is kept until the receipt it may have left expires, at most `RECEIPT_RECOVERY_MAX_KEYS` at
 * once: when full, a call under a new key is refused before its admission, so no key that may still need recovering is
 * ever dropped. A key whose admission is awaiting the store holds a slot too, until the store answers.
 */
export function createRecoverySlots() {
  const unanswered = new Map<string, number>()
  const admitting = new Map<string, number>()
  const held = (): number => {
    let count = unanswered.size
    for (const key of admitting.keys()) if (!unanswered.has(key)) count++
    return count
  }
  return {
    /** The key may still hold a committed reservation no call of this instance runs. */
    recoverable(key: string, at: number): boolean {
      const until = unanswered.get(key)
      if (until !== undefined && until <= at) unanswered.delete(key)
      return unanswered.has(key)
    },
    /** Every slot is held by a key that may still need recovering. */
    full(at: number): boolean {
      if (held() < RECEIPT_RECOVERY_MAX_KEYS) return false
      for (const [key, until] of unanswered) if (until <= at) unanswered.delete(key)
      return held() >= RECEIPT_RECOVERY_MAX_KEYS
    },
    admitting: (key: string): boolean => admitting.has(key),
    /** Takes the key's slot before its admission is awaited, so overlapping calls cannot all pass the check. */
    take(key: string): void {
      admitting.set(key, (admitting.get(key) ?? 0) + 1)
    },
    /** The slot passes to the key's recovery entry when the failure left one; otherwise it is free again. */
    release(key: string): void {
      const calls = admitting.get(key) ?? 0
      if (calls <= 1) admitting.delete(key)
      else admitting.set(key, calls - 1)
    },
    remember: (key: string, until: number): void => void unanswered.set(key, until),
    forget: (key: string): void => void unanswered.delete(key),
    clear: (): void => unanswered.clear(),
  }
}
