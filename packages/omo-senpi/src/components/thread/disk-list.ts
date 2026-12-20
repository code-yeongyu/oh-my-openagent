import { closeSync, openSync, readdirSync, readSync, statSync } from "node:fs"
import { basename, join, resolve, sep } from "node:path"

import { readDiskSession, sessionDirectoryPrefix, type DiskSession } from "./address-book"
import { SESSION_FACTS_WINDOW_BYTES } from "./session-facts"

/** How many session files one `thread_list` reads for its inactive rows: the newest by file time. */
const DISK_LIST_MAX_SESSIONS = 200

/**
 * How many session files one `thread_list` stats to rank by modification time: the newest by file name. A session file
 * is named `<creation time>_<id>.jsonl`, so the name orders files by creation, and the listing never stats a whole
 * session history (every workspace with `all_scope`) on each call.
 */
const DISK_LIST_MAX_STATS = 1000

const HEADER_PROBE_BYTES = 4096

export type ListDiskSessionsOptions = {
  /** Every workspace's session directories; otherwise only those of `workspaceRoots`. */
  readonly all_scope?: boolean
  readonly workspaceRoots?: readonly string[]
}

type SessionFile = { readonly path: string; readonly modified: number }

/** The durable id senpi names a session file by: `<creation time>_<id>.jsonl`. */
const fileDurableId = (path: string): string => basename(path, ".jsonl").split("_").at(-1) ?? ""

function readSessionHeaderCwd(path: string): string | null {
  let fd: number
  try {
    fd = openSync(path, "r")
  } catch {
    return null
  }
  try {
    for (const length of [HEADER_PROBE_BYTES, SESSION_FACTS_WINDOW_BYTES]) {
      const buffer = Buffer.allocUnsafe(length)
      const bytesRead = readSync(fd, buffer, 0, length, 0)
      if (bytesRead <= 0) return null
      const slice = buffer.subarray(0, bytesRead)
      const nl = slice.indexOf(0x0a)
      if (nl === -1 && bytesRead === length && length < SESSION_FACTS_WINDOW_BYTES) continue
      const firstLine = (nl === -1 ? slice : slice.subarray(0, nl)).toString("utf8").trim()
      if (firstLine.length === 0) return null
      const parsed: unknown = JSON.parse(firstLine)
      if (
        typeof parsed === "object" &&
        parsed !== null &&
        !Array.isArray(parsed) &&
        (parsed as Record<string, unknown>).type === "session" &&
        typeof (parsed as Record<string, unknown>).cwd === "string"
      )
        return (parsed as Record<string, unknown>).cwd as string
      return null
    }
    return null
  } catch {
    return null
  } finally {
    closeSync(fd)
  }
}

function directoryHeaderCwd(paths: readonly string[]): string | null {
  for (const path of paths) {
    const cwd = readSessionHeaderCwd(path)
    if (cwd !== null) return cwd
  }
  return null
}

function sessionPathsIn(directory: string): string[] {
  try {
    return readdirSync(directory)
      .filter((name) => name.endsWith(".jsonl"))
      .map((name) => join(directory, name))
  } catch {
    return []
  }
}

function statSessionFile(path: string): SessionFile[] {
  try {
    const stat = statSync(path)
    return stat.isFile() ? [{ path, modified: stat.mtimeMs }] : []
  } catch {
    return []
  }
}

/**
 * The session files a listing shows as inactive threads (a thread its engine closed stays listed): the session
 * directories of the caller's workspace (every workspace with `all_scope`): of the DISK_LIST_MAX_STATS newest files by
 * name (creation time), the newest by modification time first, at most DISK_LIST_MAX_SESSIONS of them read, each
 * through `readSessionFacts` (two bounded windows). `unread` names the durable id of every file in scope it did not read
 * (from the file name), so a listing can count the inactive threads it left out without reading them.
 */
export function listDiskSessions(
  sessionsDir: string,
  opts: ListDiskSessionsOptions = {},
): { readonly sessions: DiskSession[]; readonly unread: readonly string[] } {
  let projectDirs: string[]
  try {
    projectDirs = readdirSync(sessionsDir, { withFileTypes: true })
      .filter((entry) => (entry.isDirectory() || entry.isSymbolicLink()) && /^--.*--$/.test(entry.name))
      .map((entry) => entry.name)
  } catch {
    return { sessions: [], unread: [] }
  }
  const prefixes = opts.all_scope === true ? undefined : (opts.workspaceRoots ?? []).map(sessionDirectoryPrefix)
  // Directory encoding maps both `/` and `-` to `-`, so sibling folders like `/work-other` share `/work`'s prefix
  // (#14315, #14893): verify each workspace-scoped directory's header `cwd` before statting, reading, or counting it.
  const roots = prefixes === undefined ? undefined : (opts.workspaceRoots ?? []).map((root) => resolve(root))
  const inScope = (cwd: string): boolean => {
    if (roots === undefined) return true
    const resolved = resolve(cwd)
    return roots.some((root) => resolved === root || resolved.startsWith(root.endsWith(sep) ? root : root + sep))
  }
  const paths = projectDirs
    .filter((dir) => prefixes === undefined || prefixes.some((prefix) => dir.startsWith(prefix)))
    .flatMap((dir) => {
      const dirPaths = sessionPathsIn(join(sessionsDir, dir))
      if (roots === undefined || dirPaths.length === 0) return dirPaths
      const sampleCwd = directoryHeaderCwd(dirPaths)
      return sampleCwd !== null && inScope(sampleCwd) ? dirPaths : []
    })
    .sort((left, right) => basename(right).localeCompare(basename(left)) || left.localeCompare(right))
  const files = paths
    .slice(0, DISK_LIST_MAX_STATS)
    .flatMap(statSessionFile)
    .sort((left, right) => right.modified - left.modified || left.path.localeCompare(right.path))
  const read = files.slice(0, DISK_LIST_MAX_SESSIONS)
  const sessions = read.flatMap((file) => {
    const session = readDiskSession(file.path, null)
    return session !== null && inScope(session.cwd) ? [session] : []
  })
  const readPaths = new Set(read.map((file) => file.path))
  const unread = paths.filter((path) => !readPaths.has(path)).map(fileDurableId)
  return { sessions, unread }
}
