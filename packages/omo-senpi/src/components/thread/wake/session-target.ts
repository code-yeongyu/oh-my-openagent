import { closeSync, openSync, readSync } from "node:fs"

import { findDiskSessions } from "../address-book"
import { retirementOf } from "../retired"
import type { Retirement } from "../retired-failure"
import { closedAtOf } from "../retirement-here"
import { parseSessionLines, SESSION_FACTS_WINDOW_BYTES, summarizeSessionEntries } from "../session-facts"

/** `unknown`: a header this classifier cannot read, or a `kind` this build does not know. Never woken. */
export type WakeSessionKind = "interactive" | "child" | "worker" | "unknown"

export type WakeTarget =
  | { readonly kind: "gone" }
  | { readonly kind: "ambiguous"; readonly session_paths: readonly string[] }
  | {
      readonly kind: "found"
      readonly session_path: string
      readonly cwd: string
      readonly session_kind: WakeSessionKind
      /**
       * When the session was last closed on request (#14273): the newest unload its transcript records as done, in ms on
       * this device's clock. Absent when the transcript's tail records none (never closed that way, or by an omo that
       * sent no effect id).
       */
      readonly closed_at?: number
      /** The thread is retired (`retired.ts`): no wake opens it and every row for it is refused `target_retired`. */
      readonly retired?: Retirement
    }

/** The engine's own bound for the search of a header (senpi session-header-cwd.ts). */
export const HEADER_BYTES = 1024 * 1024

function record(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value)
}

function headerOf(path: string): Record<string, unknown> | null {
  let fd: number
  try {
    fd = openSync(path, "r")
  } catch {
    return null
  }
  try {
    // As the engine reads a header: past a byte order mark, and in a first line of up to 1 MiB.
    for (const length of [SESSION_FACTS_WINDOW_BYTES, HEADER_BYTES]) {
      const buffer = Buffer.alloc(length)
      const text = buffer
        .subarray(0, readSync(fd, buffer, 0, length, 0))
        .toString("utf8")
        .replace(/^\uFEFF/, "")
      if (text.includes("\n")) return summarizeSessionEntries(parseSessionLines(text, false, true)).header
    }
    return null
  } finally {
    closeSync(fd)
  }
}

/**
 * A session the engine spawned for a task carries its ancestry in `spawnedBy`; a header that names the host's session kind
 * `worker` is one too. Neither is woken: its parent is not live, so it would ask for every gated call and park (5.2 step 2).
 * The classifier is closed: only a header it can read, with no `kind` at all, is `interactive`. A header it cannot read
 * and a `kind` it does not know are `unknown`, which no caller wakes or reopens.
 */
function sessionKindOf(header: Record<string, unknown> | null): WakeSessionKind {
  if (header === null) return "unknown"
  if (header.kind === "worker") return "worker"
  if (record(header.spawnedBy)) return "child"
  if (header.kind === undefined) return "interactive"
  return "unknown"
}

export function resolveWakeTarget(sessionsDirectory: string, durableId: string): WakeTarget {
  const found = findDiskSessions(sessionsDirectory, durableId, { id_only: true })
  const [only] = found
  if (only === undefined) return { kind: "gone" }
  if (found.length > 1) return { kind: "ambiguous", session_paths: found.map((session) => session.session_path) }
  return wakeTargetAt(sessionsDirectory, durableId, only)
}

/** The target a transcript already found for `durableId` makes: its kind, and whether it was closed or retired. */
export function wakeTargetAt(
  sessionsDirectory: string,
  durableId: string,
  only: { readonly session_path: string; readonly cwd: string },
): Extract<WakeTarget, { readonly kind: "found" }> {
  const closedAt = closedAtOf(only.session_path)
  const retired = retirementOf(sessionsDirectory, durableId, closedAt)
  return {
    kind: "found",
    session_path: only.session_path,
    cwd: only.cwd,
    session_kind: sessionKindOf(headerOf(only.session_path)),
    ...(closedAt === undefined ? {} : { closed_at: closedAt }),
    ...(retired === undefined ? {} : { retired }),
  }
}
