/**
 * The entries a slice returns: in order until the next would pass `maxBytes`. The first entry taken always ships even
 * when it alone overruns the budget, so a page can never stall on an oversized entry. `from: "end"` fills the budget
 * from the newest entry backward (a first read, which must end at the latest message, #14173) and still returns the
 * entries oldest first. Every thread_read source applies it.
 *
 * Oversized entries (e.g., entries with large picture payloads) are replaced with a placeholder noting the omission,
 * so the read succeeds with the remaining entries rather than failing entirely with record_too_large.
 */
export function takeWithinBudget<T>(
  window: readonly T[],
  maxBytes: number,
  from: "start" | "end" = "start",
): { readonly selected: readonly T[]; readonly encodedBytes: number; readonly omitted: readonly T[] } {
  const selected: T[] = []
  let encodedBytes = 0
  const omitted: T[] = []
  for (const entry of from === "start" ? window : [...window].reverse()) {
    const size = Buffer.byteLength(JSON.stringify(entry), "utf8")
    if (selected.length > 0 && encodedBytes + size > maxBytes) {
      // Entry would exceed budget; omit it with a placeholder
      omitted.push(entry)
      // Add a placeholder noting the omission
      selected.push({
        ...entry,
        _omitted: true,
        _omissionReason: `Entry exceeds ${maxBytes}-byte budget limit`,
      } as any)
      continue
    }
    if (size > maxBytes) {
      // Individual entry exceeds budget; include it but mark as omitted with placeholder
      omitted.push(entry)
      // Add a placeholder noting the omission
      selected.push({
        ...entry,
        _omitted: true,
        _omissionReason: `Entry exceeds ${maxBytes}-byte limit (size: ${size} bytes)`,
      } as any)
    } else {
      selected.push(entry)
      encodedBytes += size
    }
  }
  if (from === "end") selected.reverse()
  return { selected, encodedBytes, omitted }
}
