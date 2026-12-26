/** Freezes a value and everything reachable from it, so code under test that writes to its input throws. */
export function deepFreeze<T>(value: T, seen = new Set<object>()): T {
  if (typeof value !== "object" || value === null || seen.has(value)) return value
  seen.add(value)
  Object.freeze(value)
  for (const nested of Object.values(value)) deepFreeze(nested, seen)
  return value
}
