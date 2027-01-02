import { isAbsolute } from "node:path"

import { escapeForDisplay } from "@oh-my-opencode/utils/escape-for-display"
import { commandWaitMs } from "../../call-budget/call-deadline"
import type { ThreadToolResult } from "../contracts"
import { threadToolFailure } from "../errors"
import { endpointOutcomeFailure, unreached } from "./outcome"
import { ACCESS_ENDED, ACCESS_REFUSED } from "./session-state"
import {
  rowStatus,
  type JsonObject,
  type RemoteCommandOutcome,
  type RemoteSessionRow,
  type RemoteThreadSurface,
} from "./ports"
import { replyData } from "./remote-ops"
import { engineRetirementOf, type Retirement } from "../retired-failure"

// What an engine that predates `find_session` (senpi#6429) answers it with; relayd refuses a record type the engine's
// advertised method table lacks as `method_unclassified`.
const NO_FIND_SESSION: ReadonlySet<string> = new Set([
  "method_unclassified",
  "unknown_command",
  "unknown_type",
  "unsupported",
  "find_session_unsupported",
])

const lacksFindSession = (outcome: RemoteCommandOutcome): boolean =>
  outcome.kind === "refused" && (NO_FIND_SESSION.has(outcome.reason) || outcome.reason.startsWith("Unknown command"))

const recordOf = (value: unknown): JsonObject | undefined =>
  typeof value === "object" && value !== null && !Array.isArray(value) ? (value as JsonObject) : undefined

/**
 * An engine that found the session (or found it ambiguous). A `none` from an engine of another agent dir is not the
 * device's answer: that engine reads different session files, so it truthfully holds no file for a thread the device's
 * own agent dir has (omo#14271 review M2). Only a found/ambiguous answer ends the search.
 */
const isFound = (outcome: RemoteCommandOutcome): boolean => {
  if (outcome.kind !== "ok") return false
  const data = replyData(outcome.response)
  return recordOf(data["found"]) !== undefined || data["ambiguous"] === true
}

const diskOnly = (outcome: RemoteCommandOutcome): boolean =>
  outcome.kind === "ok" && recordOf(replyData(outcome.response)["found"])?.["open"] === false

// Only topology, unsupported lookup and transient transport failures allow another engine to be asked.
// An unrecognised refusal, like an explicit access refusal, is authoritative.
function terminalRefusal(outcome: RemoteCommandOutcome): boolean {
  return (
    outcome.kind === "refused" &&
    (ACCESS_ENDED.has(outcome.reason) ||
      ACCESS_REFUSED.has(outcome.reason) ||
      (!lacksFindSession(outcome) &&
        outcome.reason !== "route_unlisted" &&
        outcome.reason !== "no_primary_endpoint" &&
        !unreached(outcome)))
  )
}

/** The whole fallback (every listed engine) shares this budget, so a non-live send never waits minutes (omo#14271 review L1). */
const FALLBACK_TOTAL_MS = 15_000

/**
 * An engine that did not answer the lookup: a timeout, or a refusal that is not "this engine lacks find_session" (a
 * `route_unlisted`, an error). A `lacksFindSession` refusal is an answer (the engine predates the lookup), not this.
 */
const isNonAnswer = (outcome: RemoteCommandOutcome): boolean =>
  outcome.kind === "uncertain" || (outcome.kind === "refused" && !lacksFindSession(outcome))

/**
 * omo#14271: `find_session` on `device`'s primary engine, else on each other engine it lists. The primary can be older
 * than the lookup (an older desktop runtime that took over the device's default host) while an engine beside it serves
 * it; every engine of one agent dir reads the same session files, and the lookup only reads, so asking another is safe.
 * The primary is skipped by the key the device names as its own, never by position (a host may list it last). An engine
 * that does not answer (a timeout, `route_unlisted`, an error) is passed over for the next, and so is a `none` from an
 * engine of another agent dir; only a found/ambiguous answer ends the search. The primary's own refusal stands when no
 * engine serves it, or when the device cannot list its engines.
 */
type FindSessionAnswer = {
  readonly outcome: RemoteCommandOutcome
  /** Whether the device's engine list was read, so an engine beside the primary could be asked. */
  readonly listed: boolean
  /** Whether a listed engine gave a non-answer (a timeout, an error) rather than a refusal: a retry could succeed. */
  readonly uncertain: boolean
}

async function findSession(
  remote: RemoteThreadSurface,
  device: string,
  thread: string,
  listedLive = false,
): Promise<FindSessionAnswer> {
  const rpc = { type: "find_session", durableSessionId: thread }
  const primary = await remote.sessions.endpointCommand(device, rpc)
  const unlisted =
    primary.kind === "refused" && (primary.reason === "no_primary_endpoint" || primary.reason === "route_unlisted")
  // After a live row loses its route, finding its file on the primary does not establish that it
  // is parked: the primary's open flag only covers its own registry.
  const seekOwner = unlisted || (listedLive && diskOnly(primary))
  if ((!seekOwner && !lacksFindSession(primary)) || remote.sessions.endpointKeys === undefined)
    return { outcome: primary, listed: false, uncertain: false }
  let listed: { readonly keys: readonly string[]; readonly primary?: string }
  try {
    listed = await remote.sessions.endpointKeys(device)
  } catch {
    // Listing its engines failed: the device answers only through its primary, whose refusal is the answer.
    return { outcome: primary, listed: false, uncertain: false }
  }
  const deadline = Date.now() + FALLBACK_TOTAL_MS
  let uncertain = false
  let disk = diskOnly(primary) ? primary : undefined
  for (const endpoint of listed.keys) {
    // Skip a primary that answered. An unlisted route reached no engine; a freshly listed primary
    // may itself be the owner that just came back.
    if (!unlisted && endpoint === listed.primary) continue
    const remaining = commandWaitMs(deadline - Date.now())
    if (remaining <= 0) break
    const outcome = await remote.sessions.endpointCommand(device, rpc, { endpoint, waitMs: remaining })
    if (terminalRefusal(outcome)) return { outcome, listed: true, uncertain: false }
    if (isFound(outcome)) {
      // Engines sharing an agent dir see the same file. Only its owner sees it open.
      if (seekOwner && diskOnly(outcome)) disk ??= outcome
      else return { outcome, listed: true, uncertain: false }
    }
    if (isNonAnswer(outcome)) uncertain = true
  }
  return { outcome: disk ?? primary, listed: true, uncertain }
}

const refusal = (
  code: Parameters<typeof threadToolFailure>[0],
  message: string,
  next: string,
  details: Readonly<Record<string, unknown>>,
): { readonly result: ThreadToolResult } => ({
  result: { kind: "error", error: threadToolFailure(code, message, next, details) },
})

/**
 * What the device holding a not-live row says of its session (`find_session`): `unknown` when its engine cannot say (it
 * predates the lookup), `silent` when it did not answer (no answer in time, or no route to the engine it named), which
 * proves neither that the session stopped nor that it runs (#15004).
 */
export type HolderView = "running" | "on_disk" | "absent" | "unknown" | "silent"

/**
 * The holder's own answer for a row this surface reads as not live, asked before any send path is chosen (#14184): the
 * listing and this surface's closed mark lag a reopen made elsewhere (#14179 review L4), and a wake of a session the
 * holder holds no file for waits out its deadline. An engine without the lookup is `unknown`, which the send treats as
 * on disk: an ended row is woken when this device can, anything else is `not_resumable`. A holder that does not answer
 * (refused `route_unlisted` or timed out) is `silent`: a busy host, answered `device_unavailable` with a retry (#15004).
 * An authoritative refusal (access ended or refused, or a refusal not known to allow another engine) is that failure.
 * The same answer carries the retirement the holder's engine records for the session (omo#15268).
 */
export type HolderLookup = { readonly view: HolderView; readonly retirement?: Retirement }

export async function holderLookup(
  remote: RemoteThreadSurface,
  row: RemoteSessionRow,
): Promise<HolderLookup | ReturnType<typeof endpointOutcomeFailure>> {
  return await deviceLookup(remote, row.device, row.durable_id ?? "", rowStatus(row) === "live")
}

/** What `device` says of the session it would hold under `thread` (a durable id), by the same lookup as `holderLookup`. */
export async function deviceHolderView(
  remote: RemoteThreadSurface,
  device: string,
  thread: string,
  listedLive = false,
): Promise<HolderView | ReturnType<typeof endpointOutcomeFailure>> {
  const looked = await deviceLookup(remote, device, thread, listedLive)
  return "view" in looked ? looked.view : looked
}

async function deviceLookup(
  remote: RemoteThreadSurface,
  device: string,
  thread: string,
  listedLive: boolean,
): Promise<HolderLookup | ReturnType<typeof endpointOutcomeFailure>> {
  // find_session looks a session up by its durable id; a row without one cannot be looked up.
  if (thread === "") return { view: "unknown" }
  
  const { outcome: primaryOutcome } = await findSession(remote, device, thread, listedLive)
  
  // If the primary outcome is OK, we have a result from the primary engine
  if (primaryOutcome.kind === "ok") {
    const data = replyData(primaryOutcome.response)
    const found = recordOf(data["found"])
    if (found !== undefined) {
      const retirement = engineRetirementOf(found["retirement"])
      return { view: found["open"] === true ? "running" : "on_disk", ...(retirement === undefined ? {} : { retirement }) }
    }
    return { view: data["unknown"] === true ? "absent" : "unknown" }
  }
  
  // Primary failed or returned non-ok: check if we need to list other engines
  const unlisted =
    primaryOutcome.kind === "refused" && (primaryOutcome.reason === "no_primary_endpoint" || primaryOutcome.reason === "route_unlisted")
  
  // After a live row loses its route, finding its file on the primary does not establish that it
  // is parked: the primary's open flag only covers its own registry.
  const seekOwner = unlisted || (listedLive && diskOnly(primaryOutcome))
  
  if ((!seekOwner && !isNonAnswer(primaryOutcome)) || remote.sessions.endpointKeys === undefined) {
    // If we don't need to seek owner or primary gave a non-answer, return the primary outcome
    if (terminalRefusal(primaryOutcome)) return endpointOutcomeFailure(primaryOutcome, device)
    return { view: isNonAnswer(primaryOutcome) ? "silent" : "unknown" }
  }
  
  // List all engines and check each one
  let listed: { readonly keys: readonly string[]; readonly primary?: string }
  try {
    listed = await remote.sessions.endpointKeys(device)
  } catch {
    // Listing its engines failed: the device answers only through its primary, whose refusal is the answer.
    if (terminalRefusal(primaryOutcome)) return endpointOutcomeFailure(primaryOutcome, device)
    return { view: isNonAnswer(primaryOutcome) ? "silent" : "unknown" }
  }
  
  const deadline = Date.now() + FALLBACK_TOTAL_MS
  let uncertain = false
  let disk = diskOnly(primaryOutcome) ? primaryOutcome : undefined
  
  for (const endpoint of listed.keys) {
    // Skip a primary that answered. An unlisted route reached no engine; a freshly listed primary
    // may itself be the owner that just came back.
    if (!unlisted && endpoint === listed.primary) continue
    const remaining = commandWaitMs(deadline - Date.now())
    if (remaining <= 0) break
    const outcome = await remote.sessions.endpointCommand(device, { type: "find_session", durableSessionId: thread }, { endpoint, waitMs: remaining })
    if (terminalRefusal(outcome)) return { outcome, listed: true, uncertain: false }
    if (isFound(outcome)) {
      // Engines sharing an agent dir see the same file. Only its owner sees it open.
      if (seekOwner && diskOnly(outcome)) disk ??= outcome
      else return { outcome, listed: true, uncertain: false }
    }
    if (isNonAnswer(outcome)) uncertain = true
  }
  
  return { outcome: disk ?? primaryOutcome, listed: true, uncertain }
}

