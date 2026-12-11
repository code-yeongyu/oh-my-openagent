// On POSIX an empty or `.` segment is a no-op for the kernel, even after a link, so dropping them names the path the
// opener reaches; `..` stays, because after a link it climbs from the link's target. The segment-wise walk refuses
// such segments in a missing remainder, which would leave only the lexical path for the verdict (`<own>/link//new/x`).
// Windows resolves the raw path lexically already.
export function withoutNoopSegments(target: string): string {
  if (process.platform === "win32") return target
  const segments = target.split("/")
  return segments.filter((segment, index) => index === 0 || (segment !== "" && segment !== ".")).join("/")
}
