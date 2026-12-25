/** @jsxImportSource @opentui/solid */
import { Show } from "solid-js"
import {
  BTW_SIDE_METADATA_KEY as CORE_BTW_SIDE_METADATA_KEY,
  buildBtwSideCreateBody as buildCoreBtwSideCreateBody,
  parseBtwSideMeta as parseCoreBtwSideMeta,
  type BtwSideCreateBody,
} from "../features/btw-side.ts"

// BTW side-session TUI helpers (palette-first MVP).
//
// Session identity (metadata parse) and the create body come from the
// server core lane (src/features/btw-side.ts) so the TUI and the injector
// can never drift on the wire shape: metadata key "omo_btw_side", v1 meta
// with parent_session_id and boundary_message_id (null when the parent
// had no boundary message), and a create body carrying parentID plus the
// metadata. The helpers below are TUI-only (titles, listing, boundary id
// extraction, picker options, footer line) and stay local.
//
// Deviation from the legacy btw-side UX, forced by the V2 TUI API: V2 has
// no session_prompt takeover slot, so there is no draft reading, no
// inline "/side <question>" Enter capture, and no ctrl+c-on-empty-prompt
// close. The V2 flow is palette commands that create a session, navigate
// between sessions, and delete only on the explicit close command.
// Navigating away from a side never deletes it.

export type {
  BtwSideCreateBody,
  BtwSideCreateBodyInput,
  BtwSideMeta,
  BtwSideMetadata,
} from "../features/btw-side.ts"

export const BTW_SIDE_METADATA_KEY = CORE_BTW_SIDE_METADATA_KEY
export const BTW_SIDE_METADATA_VERSION = 1 as const

export const BTW_OPEN_COMMAND_ID = "omo.btw.open"
export const BTW_TOGGLE_COMMAND_ID = "omo.btw.toggle"
export const BTW_CLOSE_COMMAND_ID = "omo.btw.close"

export const BTW_OPEN_COMMAND_TITLE = "OMO: open side session"
export const BTW_TOGGLE_COMMAND_TITLE = "OMO: side sessions"
export const BTW_CLOSE_COMMAND_TITLE = "OMO: close side session"

export type BtwSessionLike = Record<string, unknown>

/** Tolerant create-body input: parent session fields arrive untyped. */
export interface BuildBtwSideCreateBodyInput {
  parentSessionID: string
  boundaryMessageID?: string | null
  parentTitle?: unknown
  title?: unknown
  agent?: unknown
  model?: unknown
}

export interface SidePickerOption {
  title: string
  value: string
  description?: string
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value)
}

function nonEmptyString(value: unknown): string | undefined {
  return typeof value === "string" && value.trim().length > 0 ? value.trim() : undefined
}

function firstString(record: Record<string, unknown>, ...fields: string[]): string | undefined {
  for (const field of fields) {
    const found = nonEmptyString(record[field])
    if (found !== undefined) return found
  }
  return undefined
}

/**
 * Parse side-session metadata from a session-like value or a direct meta
 * record. Delegates to the core parser; returns undefined when the value
 * is not a v1 side marker with a parent session id.
 */
export function parseSideMeta(sessionLike: unknown): ReturnType<typeof parseCoreBtwSideMeta> {
  return parseCoreBtwSideMeta(sessionLike)
}

export const parseBtwSideMeta = parseCoreBtwSideMeta

export function isSideSession(sessionLike: unknown): boolean {
  return parseSideMeta(sessionLike) !== undefined
}

/** Session id from any tolerant shape: id, sessionID, info.id, data.id. */
export function sessionIDOf(sessionLike: unknown): string {
  if (!isRecord(sessionLike)) return ""
  const direct = firstString(sessionLike, "id", "sessionID", "sessionId")
  if (direct !== undefined) return direct
  if (isRecord(sessionLike["info"])) {
    const nested = firstString(sessionLike["info"], "id", "sessionID")
    if (nested !== undefined) return nested
  }
  if (isRecord(sessionLike["data"])) return sessionIDOf(sessionLike["data"])
  return ""
}

/** Session title from any tolerant shape, or "" when absent. */
export function sessionTitleOf(sessionLike: unknown): string {
  if (!isRecord(sessionLike)) return ""
  const direct = firstString(sessionLike, "title")
  if (direct !== undefined) return direct
  if (isRecord(sessionLike["info"])) {
    const nested = firstString(sessionLike["info"], "title")
    if (nested !== undefined) return nested
  }
  if (isRecord(sessionLike["data"])) return sessionTitleOf(sessionLike["data"])
  return ""
}

/** Last update time (epoch ms) from tolerant shapes; 0 when absent. */
export function sessionUpdatedAtOf(sessionLike: unknown): number {
  if (!isRecord(sessionLike)) return 0
  const candidates: unknown[] = [
    sessionLike["updatedAt"],
    sessionLike["updated_at"],
    sessionLike["updated"],
    isRecord(sessionLike["time"]) ? sessionLike["time"]["updated"] : undefined,
    isRecord(sessionLike["time"]) ? sessionLike["time"]["created"] : undefined,
    sessionLike["createdAt"],
  ]
  for (const candidate of candidates) {
    if (typeof candidate === "number" && Number.isFinite(candidate) && candidate >= 0) return candidate
  }
  if (isRecord(sessionLike["data"])) return sessionUpdatedAtOf(sessionLike["data"])
  if (isRecord(sessionLike["info"])) return sessionUpdatedAtOf(sessionLike["info"])
  return 0
}

/** Short display form of a session id: first 12 chars plus "..." when longer. */
export function shortSessionID(sessionID: unknown): string {
  const value = nonEmptyString(sessionID) ?? ""
  if (value.length <= 12) return value
  return `${value.slice(0, 12)}...`
}

/**
 * Title for a new side session. Mirrors the legacy "BTW plus summary"
 * prefix, using the parent title as the summary because the palette MVP
 * creates the side before any question is typed.
 */
export function sideTitleFor(parentTitle?: unknown): string {
  const collapsed = typeof parentTitle === "string" ? parentTitle.replace(/\s+/g, " ").trim() : ""
  if (collapsed.length === 0) return "BTW · New side"
  return `BTW · ${collapsed.slice(0, 64)}`
}

function compareSideSessions(a: unknown, b: unknown): number {
  const updatedA = sessionUpdatedAtOf(a)
  const updatedB = sessionUpdatedAtOf(b)
  if (updatedA !== updatedB) return updatedB - updatedA
  const idA = sessionIDOf(a)
  const idB = sessionIDOf(b)
  return idA < idB ? -1 : idA > idB ? 1 : 0
}

/**
 * Sessions whose side metadata points at parentID, newest update first.
 * Non-arrays and junk entries degrade to fewer rows, never a throw. The
 * original entries are returned unchanged.
 */
export function listSideSessionsForParent<T>(sessions: unknown, parentID: unknown): T[] {
  const parent = nonEmptyString(parentID) ?? ""
  if (parent.length === 0 || !Array.isArray(sessions)) return []
  const matches = sessions.filter((session) => {
    const meta = parseSideMeta(session)
    return meta !== undefined && meta.parent_session_id === parent
  })
  matches.sort(compareSideSessions)
  return matches as T[]
}

/** Dialog options for the side-session picker, newest first. */
export function pickerOptionsForSideSessions(sessions: unknown, parentID: unknown): SidePickerOption[] {
  const sides = listSideSessionsForParent<unknown>(sessions, parentID)
  return sides.map((session, index) => {
    const sessionID = sessionIDOf(session)
    const title = sessionTitleOf(session) || (sessionID ? `Side session ${shortSessionID(sessionID)}` : `BTW #${index + 1}`)
    const description = footerSideLine(session)
    return description.length > 0 ? { title, value: sessionID, description } : { title, value: sessionID }
  })
}

/**
 * Id of the last message that carries one, scanning newest first. Tolerant
 * of {id}, {info:{id}}, and {messageID} shapes; "" when none do.
 */
export function boundaryMessageIdOf(messages: unknown): string {
  if (!Array.isArray(messages)) return ""
  for (let index = messages.length - 1; index >= 0; index -= 1) {
    const message = messages[index]
    if (!isRecord(message)) continue
    const direct = firstString(message, "id", "messageID", "messageId")
    if (direct !== undefined) return direct
    if (isRecord(message["info"])) {
      const nested = firstString(message["info"], "id", "messageID")
      if (nested !== undefined) return nested
    }
  }
  return ""
}

/**
 * Footer text for a side session: "side of <parent-short>", or "" when the
 * input is not a side marker. Accepts a meta record or a session-like.
 */
export function footerSideLine(meta: unknown): string {
  const parsed = parseSideMeta(meta)
  if (parsed === undefined) return ""
  const short = shortSessionID(parsed.parent_session_id)
  return short.length > 0 ? `side of ${short}` : ""
}

function modelForCreateBody(model: unknown): BtwSideCreateBody["model"] {
  if (typeof model === "string") {
    const trimmed = model.trim()
    return trimmed.length > 0 ? trimmed : undefined
  }
  if (!isRecord(model)) return undefined
  const id = firstString(model, "id", "modelID", "modelId")
  const providerID = firstString(model, "providerID", "providerId", "provider")
  if (id === undefined || providerID === undefined) return undefined
  const variant = nonEmptyString(model["variant"])
  return variant !== undefined ? { id, providerID, variant } : { id, providerID }
}

/** TUI create body: the core body without the host parentID (see below). */
export type BtwTuiCreateBody = Omit<BtwSideCreateBody, "parentID">

/**
 * Create body for session.create. Sanitizes untyped parent fields (a
 * blank agent or a malformed model is omitted, never forwarded), then
 * delegates to the core builder. One deliberate deviation: the host
 * parentID is dropped. The core builder sets it, but live smoke on host
 * 2.5.1 shows a session with parentID renders as a subagent child view
 * with no prompt composer, so a typed side question goes nowhere.
 * Legacy sides are root sessions linked only by omo_btw_side metadata;
 * the TUI keeps that shape until the core builder drops parentID too.
 */
export function buildBtwSideCreateBody(input: BuildBtwSideCreateBodyInput): BtwTuiCreateBody {
  const boundary = typeof input.boundaryMessageID === "string" ? input.boundaryMessageID.trim() : undefined
  const { parentID: droppedParentID, ...body } = buildCoreBtwSideCreateBody({
    parentSessionID: nonEmptyString(input.parentSessionID) ?? "",
    boundaryMessageID: boundary !== undefined && boundary.length > 0 ? boundary : undefined,
    title: nonEmptyString(input.title) ?? sideTitleFor(input.parentTitle),
    agent: nonEmptyString(input.agent),
    model: modelForCreateBody(input.model),
  })
  void droppedParentID
  return body
}

export interface SideFooterStatusProps {
  line?: string
  meta?: unknown
}

export function SideFooterStatus(props: SideFooterStatusProps) {
  const line = props.line !== undefined ? props.line : footerSideLine(props.meta ?? null)
  if (!line) {
    return (
      <Show when={false}>
        <text> </text>
      </Show>
    )
  }
  return <text>{line}</text>
}
