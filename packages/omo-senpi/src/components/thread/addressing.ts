/**
 * Addressing and scope resolution for the thread tool family.
 *
 * Every entry point returns its outcome as data: the error branch is a
 * discriminated `{ kind: "error", ... }` object carrying a taxonomy code and
 * a `next_action` that names thread_list, so a runner hands the failure
 * straight to the model instead of catching (authoring rules R6/R7).
 *
 * Resolution ladder (spec order):
 *   1. An exact durable-id match wins immediately. Scoped callers only see
 *      the hit when it shares their workspace; a hit outside the default
 *      scope is `scope_denied` and never degrades to `not_found`, even when a
 *      same-named thread is visible, because the id already names one thread.
 *   2. Otherwise the target is matched against NFKC-normalized names over the
 *      visible entries: one match resolves as a name, two or more are
 *      `ambiguous_target` with candidates. With no visible match, same-device
 *      entries outside the caller's workspace that carry the name make the miss
 *      `scope_denied` with the all_scope recovery, never `not_found`: a thread
 *      this device holds must not read as absent, or the relay leg answers for
 *      it (on a plan without a relay, with a paid-plan refusal).
 *   3. With no name match, an address of at least 8 hex characters (hyphens
 *      allowed) that starts exactly one entry's durable id resolves to it as
 *      `id_prefix`, scoped like an id hit; two or more are `ambiguous_target`
 *      with candidates, zero is `not_found`. `id_prefix: false` turns the
 *      step off (an approved reply resolves only by the sender's exact id or name);
 *      `id_prefix: { exclude }` leaves that thread out of the prefix candidates (a
 *      send never targets its own caller, whose UUIDv7 id shares the first 8 hex
 *      characters with every thread created within about a minute of it).
 *
 * Workspace scope: two paths share one workspace when they sit inside the
 * same git work tree (canonical `git rev-parse --show-toplevel` equality;
 * linked work trees of one repository count as separate workspaces), and
 * when neither side is in git, when their realpath'd directories are equal.
 * `all_scope: true` widens visibility to every entry the daemon knows.
 */

import { matchThread, rowKey, rowName, type LadderView } from "@oh-my-opencode/thread-address-core"
import { escapeForDisplay, hasControlCharacter } from "@oh-my-opencode/utils/escape-for-display"
import {
  normalizeName,
  SESSION_ID_SHAPE,
  THREAD_ID_SHAPE as DURABLE_ID_SHAPE,
} from "@oh-my-opencode/thread-address-core"
import { execFileSync } from "node:child_process"
import type { RemoteSessionRow } from "./remote/ports"
import { realpathSync } from "node:fs"
import { basename } from "node:path"

import type { ThreadStatus, ThreadSummary } from "./contracts"
import { threadToolFailure, type ThreadErrorCode } from "./errors"

// A thread as the addressing layer sees it: the shared summary plus the
// optional last-message preview the discovery layer may already have loaded.
export type ThreadAddressEntry = ThreadSummary & {
  readonly preview?: string
  /** The account device holding the thread when it is not this one (decision 0027: one address book across transports). */
  readonly device?: string
  /** Account aliases this thread holds (the registry answered them for the address being resolved). */
  readonly aliases?: readonly string[]
  /**
   * Ephemeral session ids that name this same thread: the host routing id (`rpc-N`, a short engine session id)
   * or another device's listing key, when it differs from `thread_id`. Addressing one resolves to `thread_id`.
   */
  readonly session_ids?: readonly string[]
  /** How a send reaches the thread when it is not local: the relay transport and the listing row it dispatches to. */
  readonly transport?: { readonly kind: "relay"; readonly row: RemoteSessionRow }
}

/** The candidate payload every ambiguity error carries (up to ten). */
export type ThreadCandidate = {
  /** The address to pass back as `thread`. */
  readonly thread: string
  readonly name: string
  readonly cwd: string
  readonly preview: string
  readonly updatedAt: string | null
  readonly state: ThreadStatus
  /** The account device that holds it, when the candidates span devices (a name matched across the account). */
  readonly device?: string
  /** `name` is a fallback (thread-address-core `rowName`): the thread has no name of its own. */
  readonly unnamed?: true
}

/** How a resolveTarget hit was found. */
export type ThreadTargetResolution = "id" | "alias" | "name" | "id_prefix"

/** Which fuzzy signal produced the accepted score. */
export type ThreadFuzzyBasis = "name" | "preview" | "cwd"

export type ThreadResolveOptions = {
  /** Address threads in every workspace instead of only the caller's. */
  readonly all_scope?: boolean
  /** The caller's workspace root; required for the default scoped path. */
  readonly callerWorkspaceRoot?: string
  /**
   * Resolve a unique durable-id prefix of at least 8 hex characters after the name step misses (default true);
   * `{ exclude }` resolves it without that thread among the candidates.
   */
  readonly id_prefix?: boolean | { readonly exclude: string }
}

/** Flat data-error shape: a taxonomy code plus the recovery prompt. */
export type ThreadAddressError = {
  readonly kind: "error"
  readonly code: ThreadErrorCode
  readonly message: string
  readonly next_action: string
  readonly candidates?: readonly ThreadCandidate[]
}

export type ThreadResolveResult =
  | { readonly kind: "ok"; readonly entry: ThreadAddressEntry; readonly resolution: ThreadTargetResolution }
  | ThreadAddressError

export type ThreadFuzzyResult =
  | {
      readonly kind: "ok"
      readonly entry: ThreadAddressEntry
      readonly score: number
      readonly basis: ThreadFuzzyBasis
    }
  | ThreadAddressError

export type ThreadNameConflictResult = { readonly kind: "ok" } | ThreadAddressError

const AMBIGUOUS_CANDIDATE_LIMIT = 10
const FUZZY_MIN_QUERY_LENGTH = 3
const FUZZY_MAX_CANDIDATES = 500
const FUZZY_PREVIEW_WEIGHT = 0.85
const FUZZY_CWD_WEIGHT = 0.7
const FUZZY_ACCEPT_SCORE = 0.72
const FUZZY_ACCEPT_MARGIN = 0.08

/** The one name comparison of threads and devices (thread-address-core `normalizeName`). */
export const normalizeThreadName = normalizeName

type Guarded =
  { readonly ok: true; readonly normalized: string } | { readonly ok: false; readonly error: ThreadAddressError }

function guardInput(value: string, what: string): Guarded {
  if (typeof value !== "string") {
    return {
      ok: false,
      error: addressError(
        "invalid_arguments",
        `The ${what} must be a string.`,
        `Pass a thread value or a unique name from thread_list (tool.thread_list() in an eval cell) as the ${what}.`,
      ),
    }
  }
  // The whitespace controls (tab, line feed, vertical tab, form feed, carriage return) fold into a space as before (the
  // whitespace pass); every other control character, C1 included, is refused.
  if (hasControlCharacter(value.replace(/[\t\n\v\f\r]/g, " "))) {
    return {
      ok: false,
      error: addressError(
        "invalid_arguments",
        `The ${what} contains control characters.`,
        `Remove the control characters and retry, or pass an address from thread_list (tool.thread_list() in an eval cell).`,
      ),
    }
  }
  const normalized = normalizeThreadName(value)
  if (normalized.length === 0) {
    return {
      ok: false,
      error: addressError(
        "invalid_arguments",
        `The ${what} is empty.`,
        `Pass a thread value or a unique name from thread_list (tool.thread_list() in an eval cell) as the ${what}.`,
      ),
    }
  }
  return { ok: true, normalized }
}

// The flat data error is built through the shared failure factory so the code
// stays taxonomy-validated; candidates ride both the top level (the addressing
// contract) and details (the ThreadDataError convention in errors.ts).
function addressError(
  code: ThreadErrorCode,
  message: string,
  nextAction: string,
  candidates?: readonly ThreadCandidate[],
): ThreadAddressError {
  const failure = threadToolFailure(code, message, nextAction, candidates === undefined ? undefined : { candidates })
  return candidates === undefined ? { kind: "error", ...failure } : { kind: "error", ...failure, candidates }
}

/** What a candidate is passed back as: its thread id, or for a listed row that publishes none, its row key. */
const candidateThread = (entry: ThreadAddressEntry): string =>
  entry.thread_id === "" && entry.transport !== undefined ? rowKey(entry.transport.row) : entry.thread_id

const ladderView = (entry: ThreadAddressEntry): LadderView => ({
  id: entry.thread_id,
  ...(entry.session_ids === undefined ? {} : { keys: entry.session_ids }),
  ...(entry.aliases === undefined ? {} : { aliases: entry.aliases }),
  name: entry.name,
})

function toCandidate(entry: ThreadAddressEntry): ThreadCandidate {
  // #13304: a candidate from another device prints its title and project escaped; the entry itself stays as received.
  const shown = entry.transport?.kind === "relay" ? escapeForDisplay : (text: string) => text
  const named = rowName({ name: entry.name, first_message: entry.preview, folder: entry.cwd })
  return {
    thread: candidateThread(entry),
    name: shown(named.name),
    ...(named.unnamed ? { unnamed: true } : {}),
    cwd: shown(entry.cwd),
    preview: entry.preview ?? "",
    updatedAt: entry.updated_at,
    state: entry.status,
    ...(entry.device === undefined ? {} : { device: entry.device }),
  }
}

// Most recently updated first, thread_id ascending as the deterministic
// tiebreak, capped at the candidate limit.
function toCandidates(matches: readonly ThreadAddressEntry[]): readonly ThreadCandidate[] {
  // When the candidates span devices, this device's threads say so too, so the caller can tell them apart.
  const spans = matches.some((entry) => entry.device !== undefined)
  return [...matches]
    .map((entry) =>
      spans && entry.device === undefined && entry.transport === undefined ? { ...entry, device: "here" } : entry,
    )
    .sort((a, b) =>
      (a.transport === undefined) !== (b.transport === undefined)
        ? a.transport === undefined
          ? -1
          : 1
        : a.updated_at === b.updated_at
          ? a.thread_id < b.thread_id
            ? -1
            : 1
          : a.updated_at === null
            ? 1
            : b.updated_at === null
              ? -1
              : a.updated_at < b.updated_at
                ? 1
                : -1,
    )
    .slice(0, AMBIGUOUS_CANDIDATE_LIMIT)
    .map(toCandidate)
}

function canonicalPath(path: string): string {
  try {
    return realpathSync(path)
  } catch {
    return path
  }
}

function gitWorktreeRoot(dir: string): string | null {
  try {
    const output = execFileSync("git", ["-C", dir, "rev-parse", "--show-toplevel"], {
      encoding: "utf8",
      stdio: ["ignore", "pipe", "ignore"],
      timeout: 5000,
      // git.exe is console-subsystem: without this each root lookup flashes a console window that
      // Windows foregrounds, stealing the user's focus (#8501).
      windowsHide: true,
    })
    const trimmed = output.trim()
    return trimmed.length === 0 ? null : trimmed
  } catch {
    return null
  }
}

// One memoized root lookup per resolution call: a 500-entry scope check
// triggers at most one git invocation per distinct cwd.
function makeRootResolver(): (dir: string) => string | null {
  const cache = new Map<string, string | null>()
  return (dir: string) => {
    if (cache.has(dir)) return cache.get(dir) ?? null
    const root = gitWorktreeRoot(dir)
    cache.set(dir, root)
    return root
  }
}

function sameWorkspace(entryCwd: string, callerRoot: string, rootOf: (dir: string) => string | null): boolean {
  const entryRoot = rootOf(entryCwd)
  const callerRootTop = rootOf(callerRoot)
  if (entryRoot !== null && callerRootTop !== null) {
    return canonicalPath(entryRoot) === canonicalPath(callerRootTop)
  }
  return canonicalPath(entryCwd) === canonicalPath(callerRoot)
}

/**
 * Every path the caller's workspace can be spelled as: the root, its git top level (a session in any
 * directory under it shares the workspace), and the realpath of each. A session directory named
 * after one of them may hold a thread `resolveTarget` would judge in scope.
 */
export function workspaceDirectories(callerWorkspaceRoot: string): string[] {
  const root = callerWorkspaceRoot.trim()
  if (root.length === 0) return []
  const top = gitWorktreeRoot(root)
  const spelled = top === null ? [root] : [root, top]
  return [...new Set(spelled.flatMap((path) => [path, canonicalPath(path)]))]
}

/**
 * The entries that belong to the caller's workspace, judged exactly as the scoped name ladder in
 * `resolveTarget` judges them. Without a caller root nothing is in scope: listing every workspace
 * under a "workspace" label is what `all_scope` exists to make explicit.
 */
export function workspaceEntries(
  entries: readonly ThreadAddressEntry[],
  callerWorkspaceRoot: string | undefined,
): ThreadAddressEntry[] {
  const callerRoot = typeof callerWorkspaceRoot === "string" ? callerWorkspaceRoot.trim() : ""
  if (callerRoot.length === 0) return []
  const rootResolver = makeRootResolver()
  return entries.filter((entry) => sameWorkspace(entry.cwd, callerRoot, rootResolver))
}

function scopedIdHit(
  entry: ThreadAddressEntry,
  opts: ThreadResolveOptions,
  callerRoot: string,
  hasCallerRoot: boolean,
  rootResolver: (dir: string) => string | null,
): ThreadResolveResult {
  // A thread on another device belongs to the account, not to a workspace of this device (decision 0027).
  if (opts.all_scope === true || entry.transport !== undefined) return { kind: "ok", entry, resolution: "id" }
  if (!hasCallerRoot) {
    return addressError(
      "caller_context_missing",
      "Scoping an id hit needs the caller's workspace root, which this call did not provide.",
      "Set all_scope to address every workspace, or call thread_list (tool.thread_list() in an eval cell) from a session that knows its workspace.",
    )
  }
  if (sameWorkspace(entry.cwd, callerRoot, rootResolver)) return { kind: "ok", entry, resolution: "id" }
  return addressError(
    "scope_denied",
    `Thread ${entry.thread_id} exists outside this workspace.`,
    "Call thread_list with all_scope (tool.thread_list({ all_scope: true }) in an eval cell) to confirm the id, then retry with all_scope set, or target a thread in this workspace.",
  )
}

function notFound(target: string, scope: string, visible: readonly ThreadAddressEntry[]): ThreadAddressError {
  const base = `No visible thread matches "${target}" in ${scope}.`
  if (DURABLE_ID_SHAPE.test(target))
    return addressError(
      "not_found",
      `${base} No reachable endpoint lists a thread with that thread_id.`,
      "Call thread_list with all_scope (tool.thread_list({ all_scope: true }) in an eval cell) to check the id; a thread on a device that is offline is found once it is online.",
    )
  if (!SESSION_ID_SHAPE.test(target)) {
    return addressError(
      "not_found",
      base,
      "Call thread_list (tool.thread_list() in an eval cell) and pass a row's thread value or a unique name it returned.",
    )
  }
  const ids = visible
    .map((entry) => entry.thread_id)
    .filter((id) => id.length > 0)
    .slice(0, 5)
  const listed = ids.length === 0 ? "" : ` Visible thread values: ${ids.join(", ")}.`
  return addressError(
    "not_found",
    `${base} "${target}" is a session id, not a thread value. Pass the thread value thread_list (tool.thread_list() in an eval cell) shows, or omit thread / pass self for this session.${listed}`,
    "Call thread_list (tool.thread_list() in an eval cell) and pass a row's thread value.",
  )
}

/**
 * Resolve a thread address (durable id, sessionId alias, or unique name) against the entries
 * the daemon knows, restricted to the caller's workspace unless `all_scope`
 * widens it. Errors come back as data, never throws.
 */
export function resolveTarget(
  entries: readonly ThreadAddressEntry[],
  target: string,
  opts: ThreadResolveOptions = {},
): ThreadResolveResult {
  const guard = guardInput(target, "thread address")
  if (!guard.ok) return guard.error

  const callerRoot = typeof opts.callerWorkspaceRoot === "string" ? opts.callerWorkspaceRoot.trim() : ""
  const hasCallerRoot = callerRoot.length > 0
  const rootResolver = makeRootResolver()

  // The steps are thread-address-core's ladder (matchThread), shared with the remote client's sessions.resolve; this
  // function adds this device's workspace scope and words the outcome.
  // A thread on another device belongs to the account, not to a workspace of this device: it stays visible (decision 0027).
  const inScope = (entry: ThreadAddressEntry): boolean =>
    opts.all_scope === true ||
    entry.transport !== undefined ||
    (hasCallerRoot && sameWorkspace(entry.cwd, callerRoot, rootResolver))
  const hit = matchThread(entries, target, { view: ladderView, named: inScope, idPrefix: opts.id_prefix ?? true })

  // Step 1: the exact durable id wins immediately, across every entry; this device's book is listed first, so the ladder
  // answers its copy of an id another device also lists. address/bare.ts then lets the account decide when that copy is
  // only a session file (#15246).
  if (hit.kind !== "none" && hit.step === "id") {
    const first = hit.kind === "one" ? hit.entry : hit.entries[0]
    if (first !== undefined) return scopedIdHit(first, opts, callerRoot, hasCallerRoot, rootResolver)
  }

  // Step 1b: a sessionId (`rpc-N`, a short engine session id, another device's listing key) is an alias of the
  // durable thread_id. One live match resolves to that id; two are ambiguous and name the durable ids.
  if (hit.kind === "one" && hit.step === "session_id") {
    const scoped = scopedIdHit(hit.entry, opts, callerRoot, hasCallerRoot, rootResolver)
    if (scoped.kind === "error" && scoped.code === "scope_denied") {
      return addressError(
        "scope_denied",
        `Thread ${hit.entry.thread_id} (session id "${target}") exists outside this workspace.`,
        `Call thread_list with all_scope (tool.thread_list({ all_scope: true }) in an eval cell) and pass thread ${hit.entry.thread_id}, or target a thread in this workspace.`,
      )
    }
    return scoped
  }
  if (hit.kind === "many" && hit.step === "session_id") {
    const ids = hit.entries.map(candidateThread).filter((id) => id.length > 0)
    return addressError(
      "ambiguous_target",
      `${hit.entries.length} visible threads share the session id "${target}". Pass one thread: ${ids.join(", ")}.`,
      "Call thread_list (tool.thread_list() in an eval cell) and pass the exact thread value of the intended thread.",
      toCandidates(hit.entries),
    )
  }

  // Step 1c (decision 0027): an account alias names one thread account-wide, on any device, never workspace-scoped.
  if (hit.kind === "one" && hit.step === "alias") return { kind: "ok", entry: hit.entry, resolution: "alias" }

  // Steps 2 and 3 read names over the visible entries only, so a scoped call needs the caller's workspace root.
  if (opts.all_scope !== true && !hasCallerRoot) {
    return addressError(
      "caller_context_missing",
      "Scoped address resolution needs the caller's workspace root, which this call did not provide.",
      "Set all_scope to address every workspace, or call thread_list (tool.thread_list() in an eval cell) from a session that knows its workspace.",
    )
  }

  // Step 2: normalized name match over the visible entries.
  if (hit.kind === "one" && hit.step === "name") return { kind: "ok", entry: hit.entry, resolution: "name" }
  if (hit.kind === "many" && hit.step === "name") {
    return addressError(
      "ambiguous_target",
      `${hit.entries.length} visible threads share the name "${target}".`,
      "Call thread_list (tool.thread_list() in an eval cell) and pass the exact thread value of the intended thread.",
      toCandidates(hit.entries),
    )
  }

  // Step 3: a durable-id prefix, over every entry the id step sees, one entry per thread.
  if (hit.kind === "one" && hit.step === "id_prefix") {
    const scoped = scopedIdHit(hit.entry, opts, callerRoot, hasCallerRoot, rootResolver)
    return scoped.kind === "ok" ? { ...scoped, resolution: "id_prefix" } : scoped
  }
  if (hit.kind === "many" && hit.step === "id_prefix") {
    return addressError(
      "ambiguous_target",
      `${hit.entries.length} threads have an id starting with "${target}".`,
      "Pass a longer prefix or the exact thread value from the candidates.",
      toCandidates(hit.entries),
    )
  }
  const visible = entries.filter(inScope)
  // Step 2b (after the prefix, which an 8-hex name can also satisfy): the name matched nothing visible, but
  // same-device threads outside the caller's workspace carry it. The id ladder answers `scope_denied` for the same
  // fact; a name must not read as absent while the thread sits on this device.
  if (opts.all_scope !== true && hasCallerRoot) {
    const outOfScope = entries.filter(
      (entry) =>
        entry.transport === undefined &&
        !sameWorkspace(entry.cwd, callerRoot, rootResolver) &&
        normalizeThreadName(entry.name) === guard.normalized,
    )
    if (outOfScope.length > 0)
      return addressError(
        "scope_denied",
        outOfScope.length === 1
          ? `A thread named "${target}" exists on this device outside this workspace.`
          : `${outOfScope.length} threads named "${target}" exist on this device outside this workspace.`,
        "Call thread_list with all_scope (tool.thread_list({ all_scope: true }) in an eval cell) to see it, then retry with all_scope set, or target a thread in this workspace.",
        toCandidates(outOfScope),
      )
  }
  return notFound(target, opts.all_scope === true ? "the daemon-wide scope" : "this workspace", visible)
}

function trigrams(value: string): string[] {
  if (value.length < 3) return []
  const grams: string[] = []
  for (let index = 0; index + 3 <= value.length; index += 1) {
    grams.push(value.slice(index, index + 3))
  }
  return grams
}

// Soerensen-Dice over trigram multisets: twice the shared grams over the
// combined gram count, 0 when either side has no trigrams.
function diceCoefficient(left: readonly string[], right: readonly string[]): number {
  if (left.length === 0 || right.length === 0) return 0
  const counts = new Map<string, number>()
  for (const gram of left) counts.set(gram, (counts.get(gram) ?? 0) + 1)
  let shared = 0
  for (const gram of right) {
    const remaining = counts.get(gram) ?? 0
    if (remaining > 0) {
      shared += 1
      counts.set(gram, remaining - 1)
    }
  }
  return (2 * shared) / (left.length + right.length)
}

type ScoredEntry = { entry: ThreadAddressEntry; score: number; basis: ThreadFuzzyBasis }

function scoreEntry(entry: ThreadAddressEntry, queryGrams: readonly string[]): ScoredEntry {
  const nameScore = diceCoefficient(queryGrams, trigrams(normalizeThreadName(entry.name)))
  const preview = typeof entry.preview === "string" ? normalizeThreadName(entry.preview) : ""
  const previewScore = preview === "" ? 0 : FUZZY_PREVIEW_WEIGHT * diceCoefficient(queryGrams, trigrams(preview))
  const cwdScore = FUZZY_CWD_WEIGHT * diceCoefficient(queryGrams, trigrams(normalizeThreadName(basename(entry.cwd))))

  let score = nameScore
  let basis: ThreadFuzzyBasis = "name"
  if (previewScore > score) {
    score = previewScore
    basis = "preview"
  }
  if (cwdScore > score) {
    score = cwdScore
    basis = "cwd"
  }
  return { entry, score, basis }
}

/**
 * Fuzzy-resolve a partial name, transcript preview, or workspace basename via
 * trigram Dice similarity. A leader is accepted only when it scores at least
 * 0.72 and leads its runner-up by at least 0.08; a near tie is
 * ambiguous_target with candidates. Note the weights: an exact cwd-basename
 * match tops out at 0.70 and therefore can never clear the accept floor
 * alone, while a preview term can. Errors come back as data, never throws.
 */
export function fuzzyMatch(entries: readonly ThreadAddressEntry[], query: string): ThreadFuzzyResult {
  const guard = guardInput(query, "fuzzy query")
  if (!guard.ok) return guard.error
  if (guard.normalized.length < FUZZY_MIN_QUERY_LENGTH) {
    return addressError(
      "invalid_arguments",
      `A fuzzy query needs at least ${FUZZY_MIN_QUERY_LENGTH} characters; "${query}" is too short.`,
      "Pass a longer query, or call thread_list (tool.thread_list() in an eval cell) and pass a row's thread value or a unique name it returned.",
    )
  }
  if (entries.length > FUZZY_MAX_CANDIDATES) {
    return addressError(
      "ambiguous_target",
      `${entries.length} threads are in scope; the fuzzy scan is capped at ${FUZZY_MAX_CANDIDATES}.`,
      "Call thread_list (tool.thread_list() in an eval cell), pick the intended thread, and pass its thread value instead of a fuzzy query.",
    )
  }
  if (entries.length === 0) {
    return addressError(
      "not_found",
      "There is no thread to match.",
      "Call thread_list (tool.thread_list() in an eval cell) to see the addressable threads.",
    )
  }

  const queryGrams = trigrams(guard.normalized)
  const scored = entries
    .map((entry) => scoreEntry(entry, queryGrams))
    .sort((a, b) => (a.score === b.score ? (a.entry.thread_id < b.entry.thread_id ? -1 : 1) : b.score - a.score))

  const leader = scored[0]
  const runnerUp = scored[1]?.score ?? 0
  if (leader.score < FUZZY_ACCEPT_SCORE) {
    return addressError(
      "not_found",
      `No thread scored close enough to "${query}" (best ${leader.score.toFixed(3)}).`,
      "Call thread_list (tool.thread_list() in an eval cell) and pass a row's thread value, or retry with a longer, more distinctive query.",
    )
  }
  if (leader.score - runnerUp < FUZZY_ACCEPT_MARGIN) {
    return addressError(
      "ambiguous_target",
      `Several threads match "${query}" about equally (best ${leader.score.toFixed(3)}, runner-up ${runnerUp.toFixed(3)}).`,
      "Call thread_list (tool.thread_list() in an eval cell) and pass the exact thread value of the intended thread.",
      toCandidates(scored.slice(0, AMBIGUOUS_CANDIDATE_LIMIT).map((candidate) => candidate.entry)),
    )
  }
  return { kind: "ok", entry: leader.entry, score: leader.score, basis: leader.basis }
}

/**
 * The entries that can still change a `fuzzyMatch` verdict for `query`: those scoring at least the accept floor minus the
 * margin (0.64). An entry below that can neither lead nor sit within the margin of an accepted leader, so dropping it
 * changes no accepted match and no runner-up `ambiguous_target` verdict. It does change what that verdict lists: the
 * candidates `fuzzyMatch` returns with it (up to `AMBIGUOUS_CANDIDATE_LIMIT`) no longer include a dropped entry.
 * Callers use it to bound a large set (an account's ended history) before the scan cap applies, so dropped entries do
 * not count toward that cap. An invalid or too-short query keeps nothing: `fuzzyMatch` reports that query on the rest of
 * the set.
 */
export function fuzzyContenders(entries: readonly ThreadAddressEntry[], query: string): ThreadAddressEntry[] {
  const guard = guardInput(query, "fuzzy query")
  if (!guard.ok || guard.normalized.length < FUZZY_MIN_QUERY_LENGTH) return []
  const queryGrams = trigrams(guard.normalized)
  return entries.filter((entry) => scoreEntry(entry, queryGrams).score >= FUZZY_ACCEPT_SCORE - FUZZY_ACCEPT_MARGIN)
}

/**
 * Reject a thread_create name that collides, after normalization, with an
 * existing thread. There is no auto-suffix anywhere in this family: the
 * collision surfaces as data so the caller picks a new name or reuses the
 * existing thread by id.
 */
export function checkNameConflict(entries: readonly ThreadSummary[], name: string): ThreadNameConflictResult {
  const guard = guardInput(name, "thread name")
  if (!guard.ok) return guard.error

  const conflict = entries.find((entry) => normalizeThreadName(entry.name) === guard.normalized)
  if (conflict === undefined) return { kind: "ok" }
  return addressError(
    "name_conflict",
    `A thread named "${conflict.name}" (${conflict.thread_id}) already exists.`,
    "Call thread_list (tool.thread_list() in an eval cell) to reuse that thread by id, or pass a different name for the new thread.",
    [toCandidate(conflict)],
  )
}

/**
 * Whether `address` names one of `entries` by more than its exact durable id (a name, an alias or a prefix match, or an
 * ambiguity among them): the send book asks this before it reads session files from disk, so a name nothing lists is
 * looked up by name there and anything else by id only. The ladder answers it here; the send book does not run it.
 */
export function namesAnEntry(
  entries: readonly ThreadAddressEntry[],
  address: string,
  opts: { readonly all_scope?: boolean; readonly callerWorkspaceRoot: string | null | undefined },
): boolean {
  const resolved = resolveTarget([...entries], address, {
    all_scope: opts.all_scope,
    callerWorkspaceRoot: opts.callerWorkspaceRoot ?? undefined,
  })
  return resolved.kind !== "error" || resolved.code !== "not_found"
}
