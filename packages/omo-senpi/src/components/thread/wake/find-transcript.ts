import {
  closeSync,
  existsSync,
  fstatSync,
  lstatSync,
  openSync,
  readdirSync,
  readlinkSync,
  readSync,
  realpathSync,
  statSync,
} from "node:fs"
import { basename, dirname, isAbsolute, join } from "node:path"

import { HEADER_BYTES, resolveWakeTarget, type WakeTarget, wakeTargetAt } from "./session-target"

/** `unreadable`: no transcript was found, and the files gave no clear picture: one could not be read, or they moved. */
export type TranscriptLookup = WakeTarget | { readonly kind: "unreadable" }

const PROBE_BYTES = 4096
/** Pictures a lookup takes while files come and go. After the last one it says that it cannot tell. */
const PICTURES = 3
/** The engine writes a transcript's first line at once. One still unfinished after this time is a crash's. */
const UNFINISHED_MS = 60_000
/** File systems stamp a change in steps of a few ms, so a second change this soon may leave the mark as it was. */
const STAMP_MS = 20
/** Longer chains of links do not open. */
const MAX_LINKS = 40

/** A transcript's own id and folder; `none` for a file that is not this session's, `unclear` for one that may be. */
type Header = { readonly id: string; readonly cwd: string } | "none" | "unclear"
/**
 * `changedNs`: when the file, or the folder, last changed. A folder changes when a file in it comes, goes or is replaced, and
 * when the folder itself is moved, so this is its change time, not the modification time, which a move leaves alone.
 */
type Name = { readonly name: string; readonly changedNs: bigint }
type Folder = { readonly path: string; readonly changedNs: bigint; readonly names: readonly Name[] }
/** The file system as the lookup sees it; a test moves files between the two. */
export type TranscriptFiles = {
  readonly folders: (sessionsDirectory: string) => readonly Folder[]
  readonly header: (path: string, durableId: string) => Header
}

const codeOf = (error: unknown) => (error instanceof Error && "code" in error ? error.code : undefined)

/** Nothing is there: also under a file, and behind links that go round in a circle. */
const leadsNowhere = (error: unknown) => ["ENOENT", "ENOTDIR", "ELOOP"].includes(String(codeOf(error)))

/** Undefined when the path leads nowhere. */
function ifThere<T>(read: () => T): T | undefined {
  try {
    return read()
  } catch (error) {
    if (leadsNowhere(error)) return undefined
    throw error
  }
}
const statOf = (path: string) => ifThere(() => statSync(path, { bigint: true }))
const isLink = (path: string) => ifThere(() => lstatSync(path))?.isSymbolicLink() === true

/**
 * The folders a link leads through. The file behind it can come and go there while the link stays as it is. The system says
 * which folder it is: the text of a link that goes up from a linked folder names another one.
 */
function foldersBehind(link: string): readonly Folder[] {
  const folders: Folder[] = []
  for (let path = link; folders.length < MAX_LINKS;) {
    if (!isLink(path)) return folders
    const target = readlinkSync(path)
    const named = isAbsolute(target) ? dirname(target) : `${dirname(path)}/${dirname(target)}`
    const folder = ifThere(() => realpathSync.native(named))
    folders.push({ path: folder ?? named, changedNs: markOf(folder ?? named), names: [] })
    if (folder === undefined) return folders
    path = join(folder, basename(target))
  }
  return folders
}

/** When the folder last changed. One that is not there has the mark of its nearest parent, which changes when it comes or goes. */
function markOf(path: string): bigint {
  const mark = statOf(path)?.ctimeNs
  return mark ?? (dirname(path) === path ? 0n : markOf(dirname(path)))
}

/** Each folder's own mark is read before what lies in it, so a change made meanwhile shows in the next picture. */
function foldersAt(path: string): { readonly folders: readonly Folder[]; readonly inside: readonly string[] } {
  const { ctimeNs } = statSync(path, { bigint: true })
  const entries = readdirSync(path, { withFileTypes: true })
  const transcripts = entries.filter((entry) => entry.name.endsWith(".jsonl"))
  const behind = transcripts
    .filter((entry) => entry.isSymbolicLink())
    .flatMap(({ name }) => foldersBehind(join(path, name)))
  const names = transcripts.map(({ name }) => ({ name, changedNs: statOf(join(path, name))?.ctimeNs ?? 0n }))
  return {
    folders: [{ path, changedNs: ctimeNs, names }, ...behind],
    inside: entries
      .filter(
        (entry) => entry.isDirectory() || (entry.isSymbolicLink() && statOf(join(path, entry.name))?.isDirectory()),
      )
      .map((entry) => join(path, entry.name)),
  }
}

export const transcriptFiles: TranscriptFiles = {
  folders: (sessionsDirectory) => {
    try {
      const { folders, inside } = foldersAt(sessionsDirectory)
      return [...folders, ...inside.flatMap((path) => foldersAt(path).folders)]
    } catch (error) {
      // No sessions directory: this agent never held a session. A folder that went away changes the next picture.
      if (codeOf(error) === "ENOENT" && !existsSync(sessionsDirectory)) return []
      throw error
    }
  },
  header: (path, durableId) => {
    let fd: number
    try {
      fd = openSync(path, "r")
    } catch (error) {
      // A link that leads to no file holds nothing. A file that was listed and is not there now has moved.
      return leadsNowhere(error) && isLink(path) ? "none" : "unclear"
    }
    try {
      for (const length of [PROBE_BYTES, HEADER_BYTES]) {
        const buffer = Buffer.allocUnsafe(length)
        const read = buffer.subarray(0, readSync(fd, buffer, 0, length, 0))
        const end = read.indexOf(0x0a)
        if (end !== -1) return headerOf(read.subarray(0, end).toString("utf8")) ?? oddFile(fd, durableId)
        if (read.length < length) break
      }
      return oddFile(fd, durableId)
    } catch (error) {
      return codeOf(error) === "EISDIR" ? "none" : "unclear"
    } finally {
      closeSync(fd)
    }
  },
}

/** What a whole first line says; undefined when it is no entry the engine would stop at. */
function headerOf(line: string): Header | undefined {
  let header: unknown
  try {
    header = JSON.parse(line.replace(/^\uFEFF/, ""))
  } catch {
    return undefined
  }
  if (typeof header !== "object" || header === null) return undefined
  if (!("type" in header) || header.type !== "session") return "none"
  return "id" in header && typeof header.id === "string" && "cwd" in header && typeof header.cwd === "string"
    ? { id: header.id, cwd: header.cwd }
    : undefined
}

/**
 * The engine looks past a broken first line, so a file with one may still be a transcript. It is this session's only when
 * it holds the id. A line that is being written may get the id a moment later.
 */
function oddFile(fd: number, durableId: string): "none" | "unclear" {
  const { mtimeMs } = fstatSync(fd)
  if (Date.now() - mtimeMs < UNFINISHED_MS) return "unclear"
  const id = Buffer.from(durableId)
  const buffer = Buffer.allocUnsafe(HEADER_BYTES)
  for (let at = 0; ; at += buffer.length - id.length) {
    const read = readSync(fd, buffer, 0, buffer.length, at)
    if (buffer.subarray(0, read).includes(id)) return "unclear"
    if (read < buffer.length) return "none"
  }
}

const isSame = (before: readonly Folder[], after: readonly Folder[]): boolean =>
  before.length === after.length &&
  before.every(({ path, changedNs }, at) => after[at]?.path === path && after[at].changedNs === changedNs)

/**
 * `resolveWakeTarget`, for a caller that acts on an absence. That lookup trusts the file name the engine gives a
 * transcript. A miss there reads the header of every transcript the engine would find: in any folder of the sessions
 * directory or straight in it, whatever its name is. It counts only
 * when no file was unclear and no folder changed meanwhile, neither the listed ones nor those a link leads to: then no
 * transcript came, went or was replaced while the headers were read (specs/tla/remote-session-absence.tla.ts). A file that
 * was written in that time, as a running session's is, is read once more. This rests on the engine's own ways: it moves and
 * replaces transcripts by a rename, and never writes another session's header into one (senpi session-file-replace.ts). A
 * folder ABOVE a link's own target that changes places and comes back is not seen. The engine never moves such a folder.
 */
export function findTranscript(
  sessionsDirectory: string,
  durableId: string,
  files: TranscriptFiles = transcriptFiles,
): TranscriptLookup {
  const named = resolveWakeTarget(sessionsDirectory, durableId)
  if (named.kind === "ambiguous") return named
  const own = named.kind === "found" ? atItsOwnPath(named) : undefined
  if (own) return own
  const picture = () => {
    try {
      return files.folders(sessionsDirectory)
    } catch {
      return undefined
    }
  }
  let since = Date.now()
  let before = picture()
  for (let taken = 0; taken < PICTURES; taken++) {
    const isSettled = (changedNs: bigint) => Number(changedNs / 1_000_000n) < since - STAMP_MS
    const found = new Map<string, string>()
    let unclear = before === undefined
    const read = (folder: string, name: string) => {
      const path = join(folder, name)
      const header = files.header(path, durableId)
      // A file named for this session that shows no other one's header may still be its transcript.
      if (header === "unclear" || (header === "none" && name.endsWith(`_${durableId}.jsonl`))) unclear = true
      if (typeof header === "object" && header.id === durableId) found.set(path, header.cwd)
      else found.delete(path)
    }
    for (const { path, names } of before ?? []) for (const { name } of names) read(path, name)
    const start = Date.now()
    const after = picture()
    const changed = new Map(
      before?.flatMap(({ path, names }) => names.map((at) => [join(path, at.name), at.changedNs])),
    )
    // The later picture counts: a transcript that moved since it was read is where it is now, not at both places.
    const listed = new Set(after?.flatMap(({ path, names }) => names.map(({ name }) => join(path, name))))
    for (const path of found.keys()) if (!listed.has(path)) found.delete(path)
    for (const { path, names } of after ?? [])
      for (const { name, changedNs } of names)
        if (changed.get(join(path, name)) !== changedNs || !isSettled(changedNs)) read(path, name)
    const [only] = found
    if (found.size > 1) return { kind: "ambiguous", session_paths: [...found.keys()] }
    const target =
      only && atItsOwnPath(wakeTargetAt(sessionsDirectory, durableId, { session_path: only[0], cwd: only[1] }))
    if (target) return target
    if (!only && !unclear && before && after && before.every((at) => isSettled(at.changedNs)) && isSame(before, after))
      return { kind: "gone" }
    since = start
    before = after
  }
  return { kind: "unreadable" }
}

/**
 * A product may keep a transcript elsewhere and link it here. It is opened at its own path, where the engine knows it.
 * Undefined when it moved a moment ago.
 */
function atItsOwnPath<T extends { readonly session_path: string }>(target: T): T | undefined {
  return ifThere(() =>
    lstatSync(target.session_path).isSymbolicLink()
      ? { ...target, session_path: realpathSync(target.session_path) }
      : target,
  )
}
