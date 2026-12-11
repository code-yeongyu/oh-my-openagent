import { sep } from "node:path"

// On POSIX an empty or `.` segment is a no-op for the kernel, even after a link, so dropping them names the path the
// opener reaches; `..` stays, because after a link it climbs from the link's target. The segment-wise walk refuses
// such segments in a missing remainder, which would leave only the lexical path for the verdict (`<own>/link//new/x`).
// Windows resolves the raw path lexically already.
export function withoutNoopSegments(target: string): string {
  if (process.platform === "win32") return target
  const segments = target.split("/")
  return segments.filter((segment, index) => index === 0 || (segment !== "" && segment !== ".")).join("/")
}

/**
 * The canonical form of the longest prefix of `target` that `canonicalize` resolves, for a raw path that cannot be
 * canonicalized whole (a `..` after a missing segment). What the opener reaches lies under that prefix whatever the
 * remainder does, so a prefix inside another identity's memory still decides the verdict.
 */
export function deepestCanonicalPrefix(
  target: string,
  canonicalize: (path: string) => string | undefined,
): string | undefined {
  const segments = target.split(sep)
  for (let end = segments.length - 1; end > 0; end -= 1) {
    const prefix = segments.slice(0, end).join(sep)
    if (prefix === "") continue
    const canonical = canonicalize(prefix)
    if (canonical !== undefined) return canonical
  }
  return undefined
}
