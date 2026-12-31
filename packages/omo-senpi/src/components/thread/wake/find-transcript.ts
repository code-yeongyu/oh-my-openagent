import {
  closeSync,
  existsSync,
  fstatSync,
  lstatSync,
  openSync,
  readdirSync,
  readSync,
  realpathSync,
  statSync,
} from "node:fs"
import { join } from "node:path"

import { SESSION_FACTS_WINDOW_BYTES } from "../session-facts"
import { resolveWakeTarget, type WakeTarget, wakeTargetAt } from "./session-target"

/** `unreadable`: no transcript was found, and the files gave no clear picture: one could not be read, or they moved. */
export type TranscriptLookup = WakeTarget | { readonly kind: "unreadable" }

const PROBE_BYTES = 4096
/** Pictures a lookup takes while files come and go. After the last one it says that it cannot tell. */
const PICTURES = 3
/** The engine writes a transcript's first line at once. One still unfinished after this time is a crash's, and no engine opens it. */
const UNFINISHED_MS = 60_000
/** File systems stamp a change in steps of a few ms, so a second change this soon may leave a folder's mark as it was. */
const STAMP_MS = 20

/** A transcript's own id and folder; `none` for a file that is no transcript, `unclear` for one that may be any session's. */
type Header = { readonly id: string; readonly cwd: string } | "none" | "unclear"
type Folder = { readonly path: string; readonly names: readonly string[]; readonly changedNs: string }
/** The file system as the lookup sees it; a test moves files between the two. */
export type TranscriptFiles = {
  readonly folders: (sessionsDirectory: string) => readonly Folder[]
  readonly header: (path: string) => Header
}

const codeOf = (error: unknown) => (error instanceof Error && "code" in error ? error.code : undefined)

/** The folder's own change mark is read before its names, so a name that comes or goes meanwhile shows in the next picture. */
function folderAt(path: string): { readonly folder: Folder; readonly projects: readonly string[] } {
  const changedNs = String(statSync(path, { bigint: true }).mtimeNs)
  const entries = readdirSync(path, { withFileTypes: true })
  return {
    folder: {
      path,
      changedNs,
      names: entries.map((entry) => entry.name).filter((name) => name.endsWith(".jsonl")),
    },
    projects: entries
      .filter((entry) => /^--.*--$/.test(entry.name) && !entry.isFile())
      .map((entry) => join(path, entry.name)),
  }
}

export const transcriptFiles: TranscriptFiles = {
  folders: (sessionsDirectory) => {
    try {
      const { folder, projects } = folderAt(sessionsDirectory)
      return [folder, ...projects.map((path) => folderAt(path).folder)]
    } catch (error) {
      // No sessions directory: this agent never held a session. A project folder that went away changes the next picture.
      if (codeOf(error) === "ENOENT" && !existsSync(sessionsDirectory)) return []
      throw error
    }
  },
  header: (path) => {
    let fd: number
    try {
      fd = openSync(path, "r")
    } catch (error) {
      // A link whose target is gone holds nothing. A file that was listed and is not there now has moved.
      const isLink = codeOf(error) === "ENOENT" && lstatSync(path, { throwIfNoEntry: false })?.isSymbolicLink() === true
      return isLink ? "none" : "unclear"
    }
    try {
      for (const length of [PROBE_BYTES, SESSION_FACTS_WINDOW_BYTES]) {
        const buffer = Buffer.allocUnsafe(length)
        const read = buffer.subarray(0, readSync(fd, buffer, 0, length, 0))
        const end = read.indexOf(0x0a)
        if (end !== -1) return headerOf(read.subarray(0, end).toString("utf8"))
        if (read.length < length) return Date.now() - fstatSync(fd).mtimeMs < UNFINISHED_MS ? "unclear" : "none"
      }
      return "none"
    } catch (error) {
      return codeOf(error) === "EISDIR" ? "none" : "unclear"
    } finally {
      closeSync(fd)
    }
  },
}

function headerOf(line: string): Header {
  let header: unknown
  try {
    header = JSON.parse(line)
  } catch {
    return "none"
  }
  if (typeof header !== "object" || header === null || !("type" in header) || header.type !== "session") return "none"
  return "id" in header && typeof header.id === "string" && "cwd" in header && typeof header.cwd === "string"
    ? { id: header.id, cwd: header.cwd }
    : "none"
}

/**
 * `resolveWakeTarget`, for a caller that acts on an absence. That lookup trusts the file name the engine gives a
 * transcript. A miss there reads the header of every transcript, wherever it lies and whatever its name is, and counts
 * only when no file was unclear and the folders did not change meanwhile (specs/tla/remote-session-absence.tla.ts).
 */
export function findTranscript(
  sessionsDirectory: string,
  durableId: string,
  files: TranscriptFiles = transcriptFiles,
): TranscriptLookup {
  const named = resolveWakeTarget(sessionsDirectory, durableId)
  if (named.kind !== "gone") return named.kind === "found" ? atItsOwnPath(named) : named
  const picture = () => {
    try {
      return files.folders(sessionsDirectory)
    } catch {
      return undefined
    }
  }
  let since = Date.now()
  let folders = picture()
  for (let taken = 0; taken < PICTURES; taken++) {
    const found: { readonly session_path: string; readonly cwd: string }[] = []
    let unclear = folders === undefined
    for (const { path, names } of folders ?? [])
      for (const name of names) {
        const header = files.header(join(path, name))
        // A file named for this session that shows no other one's header may still be its transcript.
        if (header === "unclear" || (header === "none" && name.endsWith(`_${durableId}.jsonl`))) unclear = true
        else if (header !== "none" && header.id === durableId)
          found.push({ session_path: join(path, name), cwd: header.cwd })
      }
    const [only] = found
    if (found.length > 1) return { kind: "ambiguous", session_paths: found.map((session) => session.session_path) }
    if (only !== undefined) return atItsOwnPath(wakeTargetAt(sessionsDirectory, durableId, only))
    const start = Date.now()
    const next = picture()
    const settled = folders?.every(({ changedNs }) => Number(BigInt(changedNs) / 1_000_000n) < since - STAMP_MS)
    if (!unclear && settled && JSON.stringify(next) === JSON.stringify(folders)) return { kind: "gone" }
    since = start
    folders = next
  }
  return { kind: "unreadable" }
}

/** A product may keep a transcript elsewhere and link it here. It is opened at its own path, where the engine knows it. */
function atItsOwnPath<T extends { readonly session_path: string }>(target: T): T {
  return lstatSync(target.session_path).isSymbolicLink()
    ? { ...target, session_path: realpathSync(target.session_path) }
    : target
}
