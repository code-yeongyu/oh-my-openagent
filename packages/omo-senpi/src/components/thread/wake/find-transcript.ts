import { closeSync, lstatSync, openSync, readdirSync, readSync, realpathSync } from "node:fs"
import { join } from "node:path"

import { SESSION_FACTS_WINDOW_BYTES } from "../session-facts"
import { resolveWakeTarget, type WakeTarget, wakeTargetAt } from "./session-target"

/** `unreadable`: no transcript was found, and something that may be the session's own could not be read. */
export type TranscriptLookup = WakeTarget | { readonly kind: "unreadable" }

const PROBE_BYTES = 4096
const NAMED_ID = /_([0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12})\.jsonl$/i

/** A transcript's own id and folder; `none` for a file that is no transcript, `unfinished` for one with no whole first line. */
type Header = { readonly id: string; readonly cwd: string } | "none" | "unfinished"

function headerAt(path: string): Header {
  const fd = openSync(path, "r")
  try {
    for (const length of [PROBE_BYTES, SESSION_FACTS_WINDOW_BYTES]) {
      const buffer = Buffer.allocUnsafe(length)
      const read = buffer.subarray(0, readSync(fd, buffer, 0, length, 0))
      const end = read.indexOf(0x0a)
      if (end !== -1) return headerOf(read.subarray(0, end).toString("utf8"))
      if (read.length < length) return "unfinished"
    }
    return "none"
  } finally {
    closeSync(fd)
  }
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
 * transcript. A miss there reads the header of every transcript, wherever it lies and whatever its name is.
 */
export function findTranscript(sessionsDirectory: string, durableId: string): TranscriptLookup {
  const named = resolveWakeTarget(sessionsDirectory, durableId)
  if (named.kind !== "gone") return named.kind === "found" ? atItsOwnPath(named) : named
  const found: { readonly session_path: string; readonly cwd: string }[] = []
  let unreadable = false
  const look = (directory: string, name: string) => {
    if (!name.endsWith(".jsonl")) return
    const path = join(directory, name)
    const namedId = NAMED_ID.exec(name)?.[1]
    const mine = name.endsWith(`_${durableId}.jsonl`)
    try {
      const header = headerAt(path)
      // The engine names a transcript as it makes it, so an unfinished one under another name holds no conversation.
      if (header === "unfinished") unreadable ||= mine
      else if (header !== "none" && header.id === durableId) found.push({ session_path: path, cwd: header.cwd })
    } catch (error) {
      // A file that names another session is that session's trouble, and one that is gone since holds nothing.
      if (!isMissing(error) && (mine || namedId === undefined)) unreadable = true
    }
  }
  try {
    for (const entry of readdirSync(sessionsDirectory, { withFileTypes: true })) {
      const isProject = /^--.*--$/.test(entry.name) && !entry.isFile()
      if (!isProject) {
        look(sessionsDirectory, entry.name)
        continue
      }
      const project = join(sessionsDirectory, entry.name)
      try {
        for (const name of readdirSync(project)) look(project, name)
      } catch (error) {
        if (!isMissing(error)) unreadable = true
      }
    }
  } catch (error) {
    if (!isMissing(error)) unreadable = true
  }
  const [only] = found
  if (only === undefined) return { kind: unreadable ? "unreadable" : "gone" }
  if (found.length > 1) return { kind: "ambiguous", session_paths: found.map((session) => session.session_path) }
  return atItsOwnPath(wakeTargetAt(sessionsDirectory, durableId, only))
}

const isMissing = (error: unknown): boolean => error instanceof Error && "code" in error && error.code === "ENOENT"

/** A product may keep a transcript elsewhere and link it here. It is opened at its own path, where the engine knows it. */
function atItsOwnPath<T extends { readonly session_path: string }>(target: T): T {
  return lstatSync(target.session_path).isSymbolicLink()
    ? { ...target, session_path: realpathSync(target.session_path) }
    : target
}
