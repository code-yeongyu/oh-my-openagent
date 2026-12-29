import { lstatSync, readdirSync } from "node:fs"
import { join, relative } from "node:path"

// A leftover named only by its top-level entry cannot say which test wrote it (#16736): with parallel workers
// several files share a run root, and an entry its test removed can come back from a write that lands later.
// The history records, at the end of every test, which test file was running when each run-root entry was first
// seen, when it was last seen to go, and when it came back, so a leak report names the writer's file and worker.

const CONTENT_LIMIT = 20
const DEPTH_LIMIT = 4

type EntryHistory = { readonly firstSeenIn: string; removedIn?: string; reappearedIn?: string }

export type TempLeakHistory = {
  /** Compares the run root with the last observation, attributing every change to `file`. */
  observe(file: string): void
  /** The lines a leak report prints for one leftover entry. */
  describe(entry: string): string[]
}

function topLevelEntries(root: string): Set<string> {
  try {
    return new Set(readdirSync(root))
  } catch (error) {
    if (error instanceof Error && "code" in error && error.code === "ENOENT") return new Set()
    throw error
  }
}

/** Up to CONTENT_LIMIT paths under `path`, depth-first, each with its mtime; the rest is counted, not listed. */
export function boundedContents(path: string): string[] {
  const listed: string[] = []
  let unlisted = 0
  const walk = (dir: string, depth: number): void => {
    let names: string[]
    try {
      names = readdirSync(dir).sort()
    } catch (error) {
      if (error instanceof Error && "code" in error && (error.code === "ENOENT" || error.code === "ENOTDIR")) return
      throw error
    }
    for (const name of names) {
      const child = join(dir, name)
      const stat = lstatSync(child, { throwIfNoEntry: false })
      if (stat === undefined) continue
      if (listed.length < CONTENT_LIMIT) {
        const suffix = stat.isDirectory() ? "/" : ""
        listed.push(`${relative(path, child).replaceAll("\\", "/")}${suffix} (mtime ${stat.mtime.toISOString()})`)
      } else unlisted += 1
      if (stat.isDirectory() && depth < DEPTH_LIMIT) walk(child, depth + 1)
    }
  }
  walk(path, 1)
  if (listed.length === 0) return ["(empty)"]
  return unlisted > 0 ? [...listed, `... and ${unlisted} more`] : listed
}

export function createTempLeakHistory(root: string, pid: number = process.pid): TempLeakHistory {
  const histories = new Map<string, EntryHistory>()
  let present = new Set<string>()
  return {
    observe(file) {
      const now = topLevelEntries(root)
      for (const entry of now) {
        const history = histories.get(entry)
        if (history === undefined) histories.set(entry, { firstSeenIn: file })
        else if (!present.has(entry)) history.reappearedIn = file
      }
      for (const entry of present) {
        const history = histories.get(entry)
        if (!now.has(entry) && history !== undefined) history.removedIn = file
      }
      present = now
    },
    describe(entry) {
      const history = histories.get(entry)
      const lines = [`worker pid ${pid}, checked at ${new Date().toISOString()}`]
      if (history === undefined) lines.push("not seen at the end of any test: written after the last test ended")
      else {
        lines.push(`first seen when a test in ${history.firstSeenIn} ended`)
        if (history.removedIn !== undefined) lines.push(`gone when a test in ${history.removedIn} ended`)
        if (history.reappearedIn !== undefined) lines.push(`back when a test in ${history.reappearedIn} ended`)
      }
      try {
        return [...lines, "contents:", ...boundedContents(join(root, entry)).map((line) => `  ${line}`)]
      } catch (error) {
        const code = error instanceof Error && "code" in error ? error.code : "unknown"
        return [...lines, `contents unavailable (${code})`]
      }
    },
  }
}
