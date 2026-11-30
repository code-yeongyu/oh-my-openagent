import { existsSync, readFile } from "@oh-my-opencode/memory-core/fs"
import { join } from "node:path"
import { truncateToWidth } from "@earendil-works/pi-tui"

import {
  GitMemoryRepo,
  createLockRecord,
  memoryWriterLockPath,
  readReflectionParkFile,
  withLock,
} from "@oh-my-opencode/memory-core"

import type { MemoryIdentityContext } from "./context"
import { shownSyncFailure, type SyncStatusReader } from "./sync-status-surface"
import {
  ELLIPSIS,
  normalizeRendererText,
  rendererVisibleWidth,
  stripTerminalControls,
} from "@oh-my-opencode/senpi-task/renderer-text"
import { childFailureCause } from "./worker/failure-detail"
import { sequencedStatus } from "./wiring-context"
import { readReflectionHealth } from "./worker/health"

export const MEMORY_STATUS_KEY = "memory"
export const MEMORY_PRESSURE_SOFT_RATIO = 0.8
/** Footer budget: the assembled line drops optional segments right-to-left past this width. */
export const MEMORY_STATUS_MAX_WIDTH = 60
/** A streak at or above this many consecutive failures earns the `!N` badge. */
const STREAK_BADGE_THRESHOLD = 3
export const SYNC_BLOCKED_SEGMENT = " sync blocked"
/** Files too large to sync are held back while everything else syncs (#12284): also never trimmed. */
export const SYNC_HELD_SEGMENT = " sync held"
/** Shared health history bound so footer and RPC streaks are computed from the same window. */
export const MEMORY_HEALTH_SCAN_LIMIT = 20
/** How long a dirty-marker sample waits for an in-flight memory write to commit before the segment is dropped. */
const DIRTY_SAMPLE_LOCK_WAIT_MS = 2_000
const SECOND_MS = 1_000
const MINUTE_MS = 60 * SECOND_MS
const HOUR_MS = 60 * MINUTE_MS
const DAY_MS = 24 * HOUR_MS

export interface MemoryStatusUi {
  setStatus(key: string, text: string | undefined): void
  notify(message: string, level: "error" | "warning"): void
}

export interface GitRepoForStatus {
  head(): Promise<string | null>
  headCommitTimestamp(): Promise<number | null>
  lsTree(revision?: string, path?: string): Promise<string[]>
  show(revision: string, path: string): Promise<string>
  status(paths?: readonly string[]): Promise<string>
}

/** The optional footer segments, in render order, as computed before width trimming. */
export interface MemoryStatusSegments {
  readonly dirty: boolean
  readonly backlogSteps: number
  readonly streak: number
  readonly integrationFailure?: MemoryIntegrationFailure
  readonly parked: boolean
  /** Memory sync for this repository is failing (#10637); never trimmed from the line. */
  readonly syncBlocked?: boolean
  /** Files are held out of the push for being too large (#12284); never trimmed either. */
  readonly syncHeld?: boolean
}

export interface MemoryStatusResult {
  readonly notified: boolean
  readonly footerShown: boolean
}

export interface RefreshMemoryStatusInput {
  readonly context: MemoryIdentityContext
  readonly ui: MemoryStatusUi
  readonly compileWarnTokens: number
  readonly alreadyNotified: boolean
  readonly gitRepo?: GitRepoForStatus
  readonly now?: () => number
  readonly showFooter?: boolean
  readonly checkAdvisory?: boolean
  /** Starts a spacing-gated background dream when the committed system tree reaches soft pressure. */
  readonly requestPressureDream?: () => void
  /** Bound session whose reflection backlog feeds the ` (+N)` segment; omitted means no backlog. */
  readonly sessionId?: string
  /** Reads the repository's sync status for the ` sync blocked` segment; omitted means no segment. */
  readonly syncStatus?: SyncStatusReader
}

export async function refreshMemoryStatus(input: RefreshMemoryStatusInput): Promise<MemoryStatusResult> {
  // Taken before the first read, so a refresh that reads older state cannot replace a newer line (#13046).
  const status = sequencedStatus(input.ui)
  const repo = input.gitRepo ?? createGitRepo(input.context.identityPaths.repo)
  const head = await repo.head()
  if (head === null) return { notified: false, footerShown: false }

  let footerShown = false
  if (input.showFooter !== false) {
    const committedAt = await repo.headCommitTimestamp()
    const age = committedAt === null ? null : formatRelativeAge(committedAt * SECOND_MS, (input.now ?? Date.now)())
    if (age !== null) {
      const segments = await readMemoryStatusSegments(repo, input.context, input.sessionId, input.syncStatus, input.now)
      status.setStatus(MEMORY_STATUS_KEY, formatMemoryStatusLine(input.context.identity, age, segments))
      footerShown = true
    }
  }

  if (input.checkAdvisory === false || input.alreadyNotified) return { notified: false, footerShown }

  const estimate = await estimateSystemTokens(repo, head)
  if (estimate >= Math.floor(MEMORY_PRESSURE_SOFT_RATIO * input.compileWarnTokens)) {
    try {
      input.requestPressureDream?.()
    } catch {
      // The advisory must remain available even if pressure-dream scheduling fails synchronously.
    }
  }
  if (estimate < input.compileWarnTokens) return { notified: false, footerShown }

  input.ui.notify(
    `system memory ~${estimate} tokens exceeds advisory ${input.compileWarnTokens}; consider /doctor`,
    "warning",
  )
  return { notified: true, footerShown }
}

/**
 * Collects the footer's optional segments. Every source is best-effort: a footer is decoration,
 * so a broken git call or an unreadable state file degrades to "segment absent", never to a throw.
 */
export async function readMemoryStatusSegments(
  repo: GitRepoForStatus,
  context: MemoryIdentityContext,
  sessionId: string | undefined,
  syncStatus?: SyncStatusReader,
  now = Date.now,
): Promise<MemoryStatusSegments> {
  const [dirty, backlogSteps, reflection, parked, sync] = await Promise.all([
    readDirty(repo, context.identityPaths.locks),
    readBacklogSteps(context, sessionId),
    readReflectionStatus(context, now()),
    readParked(context),
    readSyncState(context, syncStatus),
  ])
  return { dirty, backlogSteps, ...reflection, parked, ...sync }
}

/**
 * Assembles `mem:<identity> <age>[*][ (+N)][ !N][ paused][ sync blocked| sync held]`, dropping the optional
 * segments right-to-left to fit. ` sync blocked` and ` sync held` are never dropped: they are the
 * segments that ask the person to act.
 */
export function formatMemoryStatusLine(identity: string, age: string, segments: MemoryStatusSegments): string {
  const sync =
    segments.syncBlocked === true ? SYNC_BLOCKED_SEGMENT : segments.syncHeld === true ? SYNC_HELD_SEGMENT : ""
  const base =
    segments.integrationFailure === undefined
      ? `mem:${identity} ${age}`
      : formatIntegrationFailure(segments.integrationFailure, MEMORY_STATUS_MAX_WIDTH - rendererVisibleWidth(sync))
  const optional: string[] = [
    segments.dirty ? "*" : "",
    segments.backlogSteps >= 1 ? ` (+${segments.backlogSteps})` : "",
    segments.streak >= STREAK_BADGE_THRESHOLD ? ` !${segments.streak}` : "",
    segments.parked ? " paused" : "",
  ]
  // Drop right-to-left (`paused`, then `!N`, then `(+N)`, then `*`) until the line fits the budget.
  for (let keep = optional.length; keep > 0; keep -= 1) {
    const candidate = base + optional.slice(0, keep).join("") + sync
    if (rendererVisibleWidth(candidate) <= MEMORY_STATUS_MAX_WIDTH) return candidate
  }
  return base + sync
}

/** The last reflection that did not integrate and the cause the user can act on. */
export interface MemoryIntegrationFailure {
  readonly outcome: string
  readonly reason?: string
  readonly cause?: string
  readonly conflictPaths?: readonly string[]
}

const INTEGRATION_FAILURE_PREFIX = "reflection not integrated: "
const CONFLICT_PATHS_SHOWN = 3

/**
 * The failure line in at most `width` terminal cells (#12330). The child's cause (a file, a refusal) is what the
 * person can act on, so the internal reason code is dropped first, then the outcome; only a cause that still does
 * not fit is cut, by display width so wide (CJK) text never spills past the segment's budget.
 */
function formatIntegrationFailure(failure: MemoryIntegrationFailure, width: number): string {
  const outcome = normalizeRendererText(failure.outcome)
  const reason = failure.reason === undefined ? undefined : normalizeRendererText(failure.reason)
  const cause =
    failure.conflictPaths === undefined
      ? failure.cause === undefined
        ? undefined
        : normalizeRendererText(failure.cause)
      : formatConflictPaths(failure.conflictPaths)
  const candidates = [
    reason && cause ? `${outcome} (${reason}: ${cause})` : undefined,
    cause ? `${outcome} (${cause})` : undefined,
    cause,
    reason && !cause ? `${outcome} (${reason})` : undefined,
    cause ? undefined : outcome,
  ]
  for (const candidate of candidates) {
    if (!candidate) continue
    const line = INTEGRATION_FAILURE_PREFIX + candidate
    if (rendererVisibleWidth(line) <= width) return line
  }
  return stripTerminalControls(truncateToWidth(INTEGRATION_FAILURE_PREFIX + (cause || outcome), width, ELLIPSIS))
}

function formatConflictPaths(paths: readonly string[]): string {
  const shown = paths
    .slice(0, CONFLICT_PATHS_SHOWN)
    .map((path) => stripTerminalControls(path, { preserveWhitespace: true }).replace(/[\p{Cc}\p{Zl}\p{Zp}]+/gu, "�"))
    .join(", ")
  const remaining = paths.length - CONFLICT_PATHS_SHOWN
  return remaining > 0 ? `${shown} (+${remaining} more)` : shown
}

async function readSyncState(
  context: MemoryIdentityContext,
  syncStatus: SyncStatusReader | undefined,
): Promise<{ syncBlocked: boolean; syncHeld: boolean }> {
  const none = { syncBlocked: false, syncHeld: false }
  if (syncStatus === undefined) return none
  try {
    const status = await syncStatus(context.identityPaths.repo)
    // A service freeze blocks every push (#12280), like a failing cycle; a held file alone only holds (#12284).
    if (status?.kind === "frozen") return { syncBlocked: true, syncHeld: false }
    // A file kept back by its name (#15912) only holds that file, like a held one.
    if (status?.kind === "kept_back") return { syncBlocked: false, syncHeld: true }
    const shown = shownSyncFailure(status)
    if (shown === undefined) return none
    return { syncBlocked: !shown.held, syncHeld: shown.held }
  } catch {
    return none
  }
}

/**
 * Every memory writer leaves the tree dirty from its file write until its commit, and holds the memory-write lock
 * for that whole span. Sampling under the same lock means the marker reports a settled tree: a refresh that lands
 * mid-write waits for the commit instead of catching the in-between state (#13046). A locks directory that does not
 * exist yet means no writer has ever run, so there is nothing to wait for. A lock that stays busy drops the segment.
 */
async function readDirty(repo: GitRepoForStatus, locksDir: string): Promise<boolean> {
  const sample = async (): Promise<boolean> => (await repo.status()).trim().length > 0
  try {
    if (!existsSync(locksDir)) return await sample()
    const record = await createLockRecord("memory status")
    return await withLock(memoryWriterLockPath(locksDir), record, sample, { waitTimeoutMs: DIRTY_SAMPLE_LOCK_WAIT_MS })
  } catch {
    return false
  }
}

async function readBacklogSteps(context: MemoryIdentityContext, sessionId: string | undefined): Promise<number> {
  if (sessionId === undefined || sessionId.length === 0) return 0
  try {
    const raw: unknown = JSON.parse(
      await readFile(join(context.identityPaths.transcripts, sessionId, "state.json"), "utf8"),
    )
    if (raw === null || typeof raw !== "object" || Array.isArray(raw)) return 0
    const steps = (raw as Record<string, unknown>)["steps_since_last_successful_reflection"]
    return typeof steps === "number" && Number.isFinite(steps) && steps > 0 ? Math.floor(steps) : 0
  } catch {
    return 0
  }
}

async function readParked(context: MemoryIdentityContext): Promise<boolean> {
  try {
    return (await readReflectionParkFile(context.identityPaths.reflection)).parkedAt !== undefined
  } catch {
    return false
  }
}

async function readReflectionStatus(
  context: MemoryIdentityContext,
  now: number,
): Promise<Pick<MemoryStatusSegments, "streak" | "integrationFailure">> {
  try {
    const health = await readReflectionHealth(join(context.identityPaths.reflection, "completions"), {
      limit: MEMORY_HEALTH_SCAN_LIMIT,
      now,
    })
    const last = health.integrationFailure
    if (last) {
      const cause =
        last.conflictPaths === undefined && last.detail !== undefined
          ? childFailureCause(stripTerminalControls(last.detail, { preserveWhitespace: true }))
          : undefined
      return {
        streak: health.streak,
        integrationFailure: {
          outcome: last.outcome.replaceAll("_", " "),
          ...(last.reason ? { reason: last.reason } : {}),
          ...(cause ? { cause } : {}),
          ...(last.conflictPaths === undefined ? {} : { conflictPaths: last.conflictPaths }),
        },
      }
    }
    return { streak: health.streak }
  } catch {
    return { streak: 0 }
  }
}

/**
 * The same estimate, computed once per commit. A commit is immutable, so a second caller at the same
 * HEAD is owed the identical number and nothing has to be re-read to produce it; the prompt path asks
 * on every turn and would otherwise list the tree and read every system blob each time.
 *
 * A failed read is NOT cached and NOT swallowed. Reporting zero for a repository whose size is merely
 * unknown is the one answer that silences the advisory exactly when it cannot be trusted.
 */
export async function estimateSystemTokensCached(
  repo: GitRepoForStatus,
  head: string,
  cache: Map<string, number>,
): Promise<number> {
  const cached = cache.get(head)
  if (cached !== undefined) return cached
  const estimate = await estimateSystemTokens(repo, head)
  cache.set(head, estimate)
  return estimate
}

/** Whether committed system/ at HEAD has reached the pressure target, the line that requests a pressure dream. */
export async function systemPressureReached(
  context: MemoryIdentityContext,
  compileWarnTokens: number,
  cache: Map<string, number>,
): Promise<boolean> {
  const repo = createGitRepo(context.identityPaths.repo)
  const head = await repo.head()
  if (head === null) return false
  return (
    (await estimateSystemTokensCached(repo, head, cache)) >= Math.floor(MEMORY_PRESSURE_SOFT_RATIO * compileWarnTokens)
  )
}

export async function estimateSystemTokens(repo: GitRepoForStatus, head: string): Promise<number> {
  const paths = await repo.lsTree(head)
  const systemMarkdownPaths = paths.filter(isSystemMarkdown)
  if (systemMarkdownPaths.length === 0) return 0
  const contents = await Promise.all(systemMarkdownPaths.map((path) => repo.show(head, path)))
  const totalBytes = contents.reduce((sum, content) => sum + Buffer.byteLength(content, "utf8"), 0)
  return Math.floor(totalBytes / 4)
}

function isSystemMarkdown(path: string): boolean {
  return path.startsWith("system/") && path.endsWith(".md")
}

export function formatRelativeAge(committedAt: number, now: number): string | null {
  const age = now - committedAt
  if (!Number.isFinite(age) || age < 0) return null
  if (age < MINUTE_MS) return "just now"
  if (age < HOUR_MS) return `${Math.floor(age / MINUTE_MS)}m ago`
  if (age < DAY_MS) return `${Math.floor(age / HOUR_MS)}h ago`
  return `${Math.floor(age / DAY_MS)}d ago`
}

function createGitRepo(repoPath: string): GitRepoForStatus {
  const repo = new GitMemoryRepo({ dir: repoPath, agentId: "omo-status" })
  return {
    head: () => repo.head(),
    headCommitTimestamp: () => repo.headCommitTimestamp(),
    lsTree: (revision, path) => repo.lsTree(revision, path),
    show: (revision, path) => repo.show(revision, path),
    status: (paths) => repo.status(paths ?? []),
  }
}
