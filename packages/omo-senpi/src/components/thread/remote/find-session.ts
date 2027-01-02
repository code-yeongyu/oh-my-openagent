import { isAbsolute } from "node:path"

import { escapeForDisplay } from "@oh-my-opencode/utils/escape-for-display"
import { commandWaitMs } from "../../call-budget/call-deadline"
import type { ThreadToolResult } from "../contracts"
import { threadToolFailure } from "../errors"
import { BUSY_DEVICE, endpointOutcomeFailure, unreached } from "./outcome"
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

/** An engine that knows neither the session nor a file of it. */
const saysUnknown = (outcome: RemoteCommandOutcome): boolean =>
  outcome.kind === "ok" && !isFound(outcome) && replyData(outcome.response)["unknown"] === true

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
 * engine serves it, or when the device cannot list its engines. A primary that knows no such session is one engine's
 * answer too: the session is absent only when every engine of the device was asked and none knows it.
 */
type FindSessionAnswer = {
  readonly outcome: RemoteCommandOutcome
  /** Whether the device's engine list was read, so an engine beside the primary could be asked. */
  readonly listed: boolean
  /** Whether an engine was not asked or gave a non-answer (a timeout, an error), not a refusal: a retry could succeed. */
  readonly uncertain: boolean
}

async function findSession(
  remote: RemoteThreadSurface,
  device: string,
  thread: string,
  listedLive = false,
): Promise<FindSessionAnswer> {
  const rpc = { type: "find_session", durableSessionId: thread }
  const { endpointKeys } = remote.sessions
  const primary = await remote.sessions.endpointCommand(device, rpc)
  const unlisted =
    primary.kind === "refused" && (primary.reason === "no_primary_endpoint" || primary.reason === "route_unlisted")
  // After a live row loses its route, finding its file on the primary does not establish that it
  // is parked: the primary's open flag only covers its own registry.
  // A success that says neither is no answer: the others are asked, and unless one has the session nobody can say.
  const isSilent = primary.kind === "ok" && !isFound(primary) && !saysUnknown(primary)
  const absent = saysUnknown(primary) || isSilent
  const seekOwner = unlisted || absent || (listedLive && diskOnly(primary))
  if ((!seekOwner && !lacksFindSession(primary)) || endpointKeys === undefined)
    return { outcome: primary, listed: false, uncertain: isSilent }
  const list = () => endpointKeys(device).catch(() => undefined)
  const listed = await list()
  // Listing its engines failed: the device answers only through its primary. Its refusal is the answer, an absence is not.
  if (listed === undefined) return { outcome: primary, listed: false, uncertain: absent }
  const deadline = Date.now() + FALLBACK_TOTAL_MS
  let uncertain = isSilent
  let disk = diskOnly(primary) ? primary : undefined
  // Skip a primary that answered. An unlisted route reached no engine, a freshly listed primary may itself be the owner
  // that just came back, and an absence needs every engine's own answer: the primary may be another one by now.
  const asked = new Set(unlisted || absent || listed.primary === undefined ? [] : [listed.primary])
  let keys: readonly string[] | undefined = listed.keys
  while (keys !== undefined) {
    const fresh = keys.filter((endpoint) => !asked.has(endpoint))
    for (const endpoint of fresh) asked.add(endpoint)
    const waitMs = commandWaitMs(deadline - Date.now())
    if (fresh.length > 0 && waitMs <= 0) return { outcome: disk ?? primary, listed: true, uncertain: true }
    // Side by side, so that a device with many engines answers as fast as its slowest, and the owner at once.
    const asking = fresh.map((endpoint) => remote.sessions.endpointCommand(device, rpc, { endpoint, waitMs }))
    const last = await Promise.any(
      asking.map(async (answer) => {
        const outcome = await answer
        // Engines sharing an agent dir see the same file. Only its owner sees it open.
        if (terminalRefusal(outcome) || (isFound(outcome) && !(seekOwner && diskOnly(outcome)))) return outcome
        throw outcome
      }),
    ).catch(() => undefined)
    if (last !== undefined) return { outcome: last, listed: true, uncertain: false }
    for (const outcome of await Promise.all(asking)) {
      if (diskOnly(outcome)) disk ??= outcome
      // An absence needs every engine to say that it does not know the session. An answer that says nothing is none.
      if (absent ? !isFound(outcome) && !saysUnknown(outcome) : isNonAnswer(outcome)) uncertain = true
    }
    // An engine that came while the others were asked is asked too. Only a list with no new one settles an absence.
    if (!absent || uncertain || disk !== undefined) break
    const now = await list()
    if (now === undefined) uncertain = true
    keys = now?.keys.some((key) => !asked.has(key)) === true ? now.keys : undefined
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
 * The same answer carries the retirement the holder's engine records for the session (omo#15268). `seekOwner`: every
 * engine of the device is asked when the first one has the file but does not run the session, as for a live row.
 */
export type HolderLookup = { readonly view: HolderView; readonly retirement?: Retirement }

export async function holderLookup(
  remote: RemoteThreadSurface,
  row: RemoteSessionRow,
  seekOwner = rowStatus(row) === "live",
): Promise<HolderLookup | ReturnType<typeof endpointOutcomeFailure>> {
  return await deviceLookup(remote, row.device, row.durable_id ?? "", seekOwner)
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
  const { outcome, uncertain } = await findSession(remote, device, thread, listedLive)
  if (outcome.kind !== "ok") {
    // An authoritative refusal (access ended or refused, or one not known to allow another engine) is the answer; it is
    // checked first because isNonAnswer counts every refusal but an unsupported lookup.
    if (terminalRefusal(outcome)) return endpointOutcomeFailure(outcome, device)
    return { view: isNonAnswer(outcome) ? "silent" : "unknown" }
  }
  const data = replyData(outcome.response)
  const found = recordOf(data["found"])
  if (found === undefined) return { view: !saysUnknown(outcome) ? "unknown" : uncertain ? "silent" : "absent" }
  const retirement = engineRetirementOf(found["retirement"])
  return { view: found["open"] === true ? "running" : "on_disk", ...(retirement === undefined ? {} : { retirement }) }
}

/**
 * The session file an open of `row`'s closed session takes on its own device (#14170). A listing row never names it: its
 * `path` is the session's working folder (or `"unknown"`), which the far engine opens as a directory (EISDIR). The file is
 * the one this surface's own close was told (`session_file`), else the one its holder names for the durable id
 * (`find_session`, senpi#6429); a holder that cannot say is a typed refusal naming why.
 */
export async function sessionFileOf(
  remote: RemoteThreadSurface,
  row: RemoteSessionRow,
): Promise<
  { readonly path: string; readonly cwd?: string; readonly retired?: true } | { readonly result: ThreadToolResult }
> {
  if (row.session_file !== undefined && row.session_file !== "") return { path: row.session_file }
  const thread = row.durable_id ?? ""
  const details = { device: row.device, thread }
  if (thread === "")
    return refusal(
      "not_found",
      `Device ${row.device} lists this thread with neither a session file nor a thread id, so it cannot be opened again.`,
      "Call thread_list with all_scope (tool.thread_list({ all_scope: true }) in an eval cell) and open the thread by the id it lists.",
      details,
    )
  const { outcome, listed, uncertain } = await findSession(remote, row.device, thread)
  if (lacksFindSession(outcome) && outcome.kind === "refused")
    return refusal(
      "unsupported",
      uncertain
        ? `Device ${row.device} could not be asked completely: an engine it lists did not answer the find_session lookup (a timeout or an error), so the session file of closed thread ${thread} could not be found. Retry.`
        : listed
          ? `No engine on device ${row.device} that it lists can find the session file of closed thread ${thread} by its id (find_session): its primary engine is older than that lookup (for example an older desktop app runtime running its default host), so the thread cannot be opened from here.`
          : `Device ${row.device} could not list its engines to try another, so only its primary engine could be asked, and that engine does not serve the find_session lookup; the session file of closed thread ${thread} cannot be found from here.`,
      uncertain
        ? "Retry; if it repeats, open the thread on that device."
        : "On that device, restart its default engine host with the current omo (omo daemon status there shows which engine runs it) or update omo there; or open the thread on that device.",
      { ...details, reason: escapeForDisplay(outcome.reason) },
    )
  if (outcome.kind !== "ok") return { result: endpointOutcomeFailure(outcome, row.device) }
  const data = replyData(outcome.response)
  const found = recordOf(data["found"])
  const path = found?.["sessionPath"]
  // The folder the file records: a reopen names it, so b's engine opens it without probing the path (#14296).
  const cwd = found?.["cwd"]
  // A file its engine retired opens only by an explicit reopen (`reopenRetired`, senpi#7581), which a reopen is.
  const retired = engineRetirementOf(found?.["retirement"]) === undefined ? {} : { retired: true as const }
  if (typeof path === "string" && path !== "")
    return typeof cwd === "string" && isAbsolute(cwd) ? { path, cwd, ...retired } : { path, ...retired }
  if (data["ambiguous"] === true)
    return refusal(
      "ambiguous_target",
      `Device ${row.device} holds more than one session file for thread ${thread}; none was opened.`,
      "Open the thread on that device, where its files can be told apart.",
      details,
    )
  if (uncertain || !saysUnknown(outcome))
    return refusal(
      "device_unavailable",
      `Not every engine of device ${row.device} said whether it holds thread ${thread}, so nobody can say that it does not.`,
      "Retry after details.retry_after_ms.",
      { ...details, reason: "lookup_incomplete", ...BUSY_DEVICE },
    )
  return refusal(
    "not_found",
    `Device ${row.device} holds no session file for thread ${thread}.`,
    "Call thread_list with all_scope (tool.thread_list({ all_scope: true }) in an eval cell) to find where the thread lives now.",
    details,
  )
}
