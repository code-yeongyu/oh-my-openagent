import { isRecord } from "@oh-my-opencode/utils"

import { getBtwSideMetadata } from "../features/btw-side/metadata"

type SessionLookupClient = {
  readonly session: {
    get(input: { path: { id: string } }): Promise<unknown>
  }
}

// OpenCode fixes a session's parent when it creates the session, so a link recorded here never goes stale: a task child
// stays one through cleanup, continuation and fallback (omo#10378). `null` records a session with no delegating parent.
const delegatingParents = new Map<string, string | null>()

function delegatingParentOf(info: Record<string, unknown>): string | null {
  // A /btw side session hangs off the user's own session to answer a side question; nothing delegated it.
  if (getBtwSideMetadata(isRecord(info.metadata) ? { metadata: info.metadata } : {}) !== undefined) return null
  return typeof info.parentID === "string" && info.parentID.length > 0 ? info.parentID : null
}

export function recordSessionLink(info: unknown): void {
  if (!isRecord(info) || typeof info.id !== "string" || info.id.length === 0) return
  delegatingParents.set(info.id, delegatingParentOf(info))
}

export function forgetSessionLink(sessionID: string): void {
  delegatingParents.delete(sessionID)
}

export function isKnownDelegatedChild(sessionID: string): boolean {
  return typeof delegatingParents.get(sessionID) === "string"
}

/** The session's delegating parent, read from OpenCode when not recorded yet. A session it cannot read throws. */
export async function resolveDelegatingParent(client: SessionLookupClient, sessionID: string): Promise<string | null> {
  const known = delegatingParents.get(sessionID)
  if (known !== undefined) return known
  const response = await client.session.get({ path: { id: sessionID } })
  const info = isRecord(response) && isRecord(response.data) ? response.data : undefined
  if (info === undefined) throw new Error(`session ${sessionID} could not be read to check task.allowedProviders`)
  const parent = delegatingParentOf(info)
  delegatingParents.set(sessionID, parent)
  return parent
}

export function resetDelegatedSessionLinksForTesting(): void {
  delegatingParents.clear()
}
