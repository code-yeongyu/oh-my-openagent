/**
 * Compact parent reads. A Captain reading a long-lived worker gets
 * only the header plus the twelve newest messages; full logs, diffs,
 * and screenshots travel as Drive paths, never inline in history.
 */
export const COMPACT_READ_LIMIT = 12

export type ThreadMessage = {
  readonly role: string
  readonly text: string
  readonly drivePaths?: readonly string[]
}

export type CompactThreadRead = {
  readonly header: string
  readonly messages: readonly ThreadMessage[]
  readonly omittedCount: number
  readonly drivePaths: readonly string[]
}

export function compactThreadRead(args: {
  readonly title: string
  readonly messages: readonly ThreadMessage[]
  readonly limit?: number
}): CompactThreadRead {
  const limit = args.limit ?? COMPACT_READ_LIMIT
  const newest = args.messages.slice(-limit)
  const drivePaths = [...new Set(args.messages.flatMap((m) => m.drivePaths ?? []))]
  return {
    header: args.title,
    messages: newest,
    omittedCount: Math.max(0, args.messages.length - newest.length),
    drivePaths,
  }
}

export function mediaHandoffPaths(messages: readonly ThreadMessage[]): readonly string[] {
  return [...new Set(messages.flatMap((m) => m.drivePaths ?? []))]
}

/** Inline media-sized payloads are refused; hand off by Drive path instead. */
export function assertPathOnlyMedia(payload: string): void {
  if (payload.startsWith("data:") || payload.length > 200_000) {
    throw new Error("refusing inline media payload: write it to Drive and pass the path instead")
  }
}
