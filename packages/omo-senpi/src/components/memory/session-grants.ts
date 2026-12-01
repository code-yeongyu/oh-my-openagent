// The engine's per-session grants (senpi#7944) and the memory access they leave a session.
// `ctx.session.grants` is undefined for an unrestricted session (every session before the engine
// grew the field); otherwise it names what the session may do, and memory honours two of them.

import type { MemoryIdentityContext } from "./context"

export const MEMORY_READ_GRANT = "memory.read"
export const MEMORY_WRITE_GRANT = "memory.write"

/** What a session may do with memory: read = projection, recall and status; write = capture and the memory tool. */
export type MemoryAccess = { readonly read: boolean; readonly write: boolean }

export const UNRESTRICTED_MEMORY_ACCESS: MemoryAccess = { read: true, write: true }

const NOTHING_GRANTED: ReadonlySet<string> = new Set()

/**
 * THE accessor for the session's grants: the only code that knows where the engine puts them.
 * The pinned senpi's ExtensionContext has no `session` field yet, so it is read structurally.
 * Undefined means unrestricted; a malformed value (not a Set or array of strings), or a context that
 * throws while it is read, grants nothing.
 */
export function readSessionGrants(eventCtx: unknown): ReadonlySet<string> | undefined {
  if (!isRecord(eventCtx)) return undefined
  try {
    const session: unknown = eventCtx.session
    if (session === undefined || session === null) return undefined
    if (!isRecord(session)) return NOTHING_GRANTED
    const grants: unknown = session.grants
    if (grants === undefined) return undefined
    if (!(grants instanceof Set) && !Array.isArray(grants)) return NOTHING_GRANTED
    const values: unknown[] = [...grants]
    return values.every((value): value is string => typeof value === "string") ? new Set(values) : NOTHING_GRANTED
  } catch {
    return NOTHING_GRANTED
  }
}

export function memoryAccessFrom(eventCtx: unknown): MemoryAccess {
  const grants = readSessionGrants(eventCtx)
  if (grants === undefined) return UNRESTRICTED_MEMORY_ACCESS
  return { read: grants.has(MEMORY_READ_GRANT), write: grants.has(MEMORY_WRITE_GRANT) }
}

type GrantedState = { readonly context?: MemoryIdentityContext; readonly access?: MemoryAccess }

export interface MemoryContextViews {
  /** The bound context when the session may read memory (projection, recall, status, file reads). */
  readable(sessionId: string): MemoryIdentityContext | undefined
  /** The bound context when the session may write memory (capture, facts, reflection, the memory tool). */
  writable(sessionId: string): MemoryIdentityContext | undefined
  /** The bound context when the session may do both (slash commands, which read and write). */
  full(sessionId: string): MemoryIdentityContext | undefined
}

/** A state without recorded access was bound outside the grant-aware binder and keeps unrestricted access. */
export function memoryContextViews(sessions: ReadonlyMap<string, GrantedState>): MemoryContextViews {
  const view =
    (allowed: (access: MemoryAccess) => boolean) =>
    (sessionId: string): MemoryIdentityContext | undefined => {
      const state = sessions.get(sessionId)
      return state !== undefined && allowed(state.access ?? UNRESTRICTED_MEMORY_ACCESS) ? state.context : undefined
    }
  return {
    readable: view((access) => access.read),
    writable: view((access) => access.write),
    full: view((access) => access.read && access.write),
  }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object"
}
