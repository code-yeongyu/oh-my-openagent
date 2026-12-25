/** @jsxImportSource @opentui/solid */
import { readdirSync, readFileSync, statSync } from "node:fs"
import { basename, dirname, join } from "node:path"
import { cpus } from "node:os"
import { Show } from "solid-js"
import { canonicalAgentDir, resolvePortDataDir } from "../kernel/paths.ts"

// Lane snapshot readers and pure board helpers for the TUI (DORI-COMPAT-PLAN
// 2.6 TUI additions, 3.4 W3c, 6 R5, 7 W3c exit). The TUI renders snapshots
// only: no processes, sockets, timers, or consensus live here. Every reader
// is tolerant - a missing directory, a corrupt file, or a stale shape
// degrades to an empty list or an empty line, never a throw.
//
// Board group mapping (fixed order needsYou, working, idle, doneClaimed,
// offline, other), decided here and pinned by test/tui-lanes.test.ts:
//   waiting       -> needsYou     (lane session is waiting on the lead)
//   ready         -> needsYou     (evidence-ready, awaiting lead review)
//   working       -> working
//   paused        -> idle         (deliberately stopped, not working and
//                                  not waiting on a reply)
//   done-claimed  -> doneClaimed
//   verified-done -> doneClaimed
//   lost          -> offline
//   closed, not-done, migrating -> other
//   any unknown or missing status -> other

export interface LaneSnapshot {
  key: string
  status: string
  placement?: string
  sessionID?: string
  taskID?: string
  briefPath?: string
  doneContract?: string
  startupVerdict?: string
  nudgeCount?: number
  lastNudgeAt?: number
  lastReportAt?: number
  lastActivityAt?: number
  createdAt?: number
  updatedAt?: number
  [field: string]: unknown
}

/** Structural alias: any object with a lane key and a status string groups. */
export type LaneRecordLike = LaneSnapshot

export interface BacklogSnapshot {
  id: string
  title?: string
  status?: string
  laneKey?: string
  placement?: string
  createdAt?: number
  updatedAt?: number
  [field: string]: unknown
}

export interface ReceiptSnapshot {
  id: string
  pr?: string
  sha?: string
  headSha?: string
  verdict?: string
  status?: string
  laneKey?: string
  [field: string]: unknown
}

export const LANE_BOARD_GROUP_ORDER = [
  "needsYou",
  "working",
  "idle",
  "doneClaimed",
  "offline",
  "other",
] as const

export type LaneBoardGroupName = (typeof LANE_BOARD_GROUP_ORDER)[number]

export interface LaneBoardGroups {
  needsYou: LaneSnapshot[]
  working: LaneSnapshot[]
  idle: LaneSnapshot[]
  doneClaimed: LaneSnapshot[]
  offline: LaneSnapshot[]
  other: LaneSnapshot[]
}

export interface LaneBoardCounts {
  needsYou: number
  working: number
  idle: number
  doneClaimed: number
  offline: number
  other: number
}

export const LANE_BOARD_GROUP_LABELS: Record<LaneBoardGroupName, string> = {
  needsYou: "needs-you",
  working: "working",
  idle: "idle",
  doneClaimed: "done-claimed",
  offline: "offline",
  other: "other",
}

export interface FooterLaneLineInput {
  needsYou?: number
  guardState?: string
  loopSummary?: string
}

export interface LaneBoardLineOptions {
  driftBanner?: string | null
  queuedCount?: number
  heldCount?: number
  maxPerGroup?: number
}

export interface DoriSnapshotDirs {
  /** First candidate root in read order (see resolveDoriSnapshotRoots). */
  root: string
  /**
   * Every candidate root in read order, deduped. Readers consult this list
   * per family (lanes, backlog, receipts, guard, loop): the first root that
   * has the family directory wins for that family, so during the migration
   * window a new root holding only lanes still falls back to the legacy
   * root for receipts.
   */
  roots: string[]
  /** Alias of roots: the same ordered candidate list. */
  candidates: string[]
  /**
   * Family directories under the first candidate root that has that family
   * directory present, or under root when no candidate has it yet. Readers
   * given roots re-resolve this choice on every read.
   */
  lanesDir: string
  backlogDir: string
  receiptsDir: string
  inboxDir: string
}

export interface ResolveDoriSnapshotDirsOptions {
  doriDir?: string
  dataDir?: string
  agentDir?: string
  pagesDir?: string
  /**
   * Environment for kernel path resolution (agent-dir trio and XDG).
   * Defaults to process.env: the TUI runs in the host process.
   */
  env?: NodeJS.ProcessEnv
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

function finiteCount(value: unknown): number {
  if (typeof value !== "number" || !Number.isFinite(value) || value < 0) return 0
  return Math.trunc(value)
}

function finiteTimestamp(value: unknown): number | undefined {
  return typeof value === "number" && Number.isFinite(value) && value >= 0 ? value : undefined
}

function compareText(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0
}

export function laneBoardGroupForStatus(status: unknown): LaneBoardGroupName {
  const value = typeof status === "string" ? status.trim() : ""
  switch (value) {
    case "waiting":
    case "ready":
      return "needsYou"
    case "working":
      return "working"
    case "paused":
      return "idle"
    case "done-claimed":
    case "verified-done":
      return "doneClaimed"
    case "lost":
      return "offline"
    default:
      return "other"
  }
}

export function emptyLaneBoardGroups(): LaneBoardGroups {
  return { needsYou: [], working: [], idle: [], doneClaimed: [], offline: [], other: [] }
}

export function laneBoardGroups(lanes: readonly LaneRecordLike[] | null | undefined): LaneBoardGroups {
  const groups = emptyLaneBoardGroups()
  if (!Array.isArray(lanes)) return groups
  for (const lane of lanes) {
    const status = isRecord(lane) ? lane["status"] : undefined
    groups[laneBoardGroupForStatus(status)].push(lane)
  }
  return groups
}

function countFor(counts: Partial<LaneBoardCounts> | null | undefined, group: LaneBoardGroupName): number {
  if (!isRecord(counts)) return 0
  return finiteCount(counts[group])
}

export function laneBoardCounts(
  groups: Partial<Record<LaneBoardGroupName, readonly unknown[]>> | null | undefined,
): LaneBoardCounts {
  const counts: LaneBoardCounts = { needsYou: 0, working: 0, idle: 0, doneClaimed: 0, offline: 0, other: 0 }
  if (!isRecord(groups)) return counts
  for (const group of LANE_BOARD_GROUP_ORDER) {
    const entries = groups[group]
    counts[group] = Array.isArray(entries) ? entries.length : 0
  }
  return counts
}

export function laneBoardCountsForLanes(lanes: readonly LaneRecordLike[] | null | undefined): LaneBoardCounts {
  return laneBoardCounts(laneBoardGroups(lanes))
}

/**
 * Drift banner for the lane board. Returns null when every group count is
 * unchanged (missing or invalid counts read as 0). Otherwise one line in
 * fixed group order, for example:
 * "Lanes changed: needs-you 1->3, working 2->1".
 */
export function laneBoardDrift(
  prevCounts: Partial<LaneBoardCounts> | null | undefined,
  nextCounts: Partial<LaneBoardCounts> | null | undefined,
): string | null {
  const changed: string[] = []
  for (const group of LANE_BOARD_GROUP_ORDER) {
    const prev = countFor(prevCounts, group)
    const next = countFor(nextCounts, group)
    if (prev !== next) changed.push(`${LANE_BOARD_GROUP_LABELS[group]} ${prev}->${next}`)
  }
  return changed.length > 0 ? `Lanes changed: ${changed.join(", ")}` : null
}

/**
 * One-line footer status. Absent parts are omitted and the empty string
 * means "render no lane footer line". Format, parts joined by " | ":
 * "lanes need you: N" (only when needsYou > 0), "guard: STATE" (only when
 * guardState is nonblank), and the loop summary (only when loopSummary is
 * nonblank; a missing "loop:" prefix is added, an existing one is kept).
 */
export function footerLaneLine(input: FooterLaneLineInput | null | undefined): string {
  const record: FooterLaneLineInput = isRecord(input) ? input : {}
  const parts: string[] = []
  const needsYou = finiteCount(record.needsYou)
  if (needsYou > 0) parts.push(`lanes need you: ${needsYou}`)
  const guard = nonEmptyString(record.guardState)
  if (guard !== undefined) parts.push(`guard: ${guard}`)
  const loop = nonEmptyString(record.loopSummary)
  if (loop !== undefined) parts.push(loop.startsWith("loop:") || loop.startsWith("loop ") ? loop : `loop: ${loop}`)
  return parts.join(" | ")
}

function inboxBadgeLine(options: LaneBoardLineOptions): string | null {
  const badges: string[] = []
  const queued = finiteCount(options.queuedCount)
  const held = finiteCount(options.heldCount)
  if (queued > 0) badges.push(`inbox queued: ${queued}`)
  if (held > 0) badges.push(`inbox held: ${held}`)
  return badges.length > 0 ? badges.join(" | ") : null
}

function formatBoardLines(
  counts: LaneBoardCounts,
  laneLines: Record<LaneBoardGroupName, string[]> | null,
  options: LaneBoardLineOptions,
): string[] {
  const total = LANE_BOARD_GROUP_ORDER.reduce((sum, group) => sum + counts[group], 0)
  const lines: string[] = []
  const banner = nonEmptyString(options.driftBanner ?? undefined)
  if (banner !== undefined) lines.push(banner)
  if (total === 0 && (laneLines === null || LANE_BOARD_GROUP_ORDER.every((group) => (laneLines[group] ?? []).length === 0))) {
    lines.push("Lanes: none")
  } else {
    for (const group of LANE_BOARD_GROUP_ORDER) {
      lines.push(`${LANE_BOARD_GROUP_LABELS[group]}: ${counts[group]}`)
      if (laneLines !== null) lines.push(...(laneLines[group] ?? []))
    }
  }
  const badges = inboxBadgeLine(options)
  if (badges !== null) lines.push(badges)
  return lines
}

function laneLineText(lane: LaneRecordLike): string {
  const key = nonEmptyString(isRecord(lane) ? lane["key"] : undefined) ?? "(unnamed)"
  const status = nonEmptyString(isRecord(lane) ? lane["status"] : undefined) ?? "unknown"
  return `  ${key} (${status})`
}

export function laneBoardLines(
  groups: Partial<Record<LaneBoardGroupName, readonly LaneRecordLike[]>> | null | undefined,
  options: LaneBoardLineOptions = {},
): string[] {
  const counts = laneBoardCounts(groups)
  const maxRaw = options.maxPerGroup
  const maxPerGroup =
    typeof maxRaw === "number" && Number.isFinite(maxRaw) && maxRaw > 0 ? Math.trunc(maxRaw) : undefined
  const laneLines = {} as Record<LaneBoardGroupName, string[]>
  for (const group of LANE_BOARD_GROUP_ORDER) {
    const entries = isRecord(groups) && Array.isArray(groups[group]) ? groups[group] : []
    const shown = maxPerGroup === undefined ? entries : entries.slice(0, maxPerGroup)
    laneLines[group] = shown.map((entry) => laneLineText(entry))
    if (maxPerGroup !== undefined && entries.length > shown.length) {
      laneLines[group].push(`  ... and ${entries.length - shown.length} more`)
    }
  }
  return formatBoardLines(counts, laneLines, options)
}

/** Count-only board lines, for callers that hold counts but no lane rows. */
export function laneBoardCountLines(
  counts: Partial<LaneBoardCounts> | null | undefined,
  options: LaneBoardLineOptions = {},
): string[] {
  const normalized: LaneBoardCounts = {
    needsYou: countFor(counts, "needsYou"),
    working: countFor(counts, "working"),
    idle: countFor(counts, "idle"),
    doneClaimed: countFor(counts, "doneClaimed"),
    offline: countFor(counts, "offline"),
    other: countFor(counts, "other"),
  }
  return formatBoardLines(normalized, null, options)
}

export interface LanePageLinesInput {
  lanes?: readonly LaneRecordLike[] | null
  backlog?: readonly BacklogSnapshot[] | null
  receipts?: readonly ReceiptSnapshot[] | null
}

function lanePageLine(lane: LaneRecordLike): string {
  const key = nonEmptyString(isRecord(lane) ? lane["key"] : undefined) ?? "(unnamed)"
  const status = nonEmptyString(isRecord(lane) ? lane["status"] : undefined) ?? "unknown"
  const placement = nonEmptyString(isRecord(lane) ? lane["placement"] : undefined)
  return `  ${key} [${status}]${placement !== undefined ? ` ${placement}` : ""}`
}

function backlogPageLine(item: BacklogSnapshot): string {
  const id = nonEmptyString(item.id) ?? "(unnamed)"
  const status = nonEmptyString(item.status)
  const title = nonEmptyString(item.title)
  return `  ${id}${status !== undefined ? ` [${status}]` : ""}${title !== undefined ? ` ${title}` : ""}`
}

function receiptPageLine(item: ReceiptSnapshot): string {
  const id = nonEmptyString(item.id) ?? "(unnamed)"
  const verdict = nonEmptyString(item.verdict)
  const status = nonEmptyString(item.status)
  const detail = verdict ?? (status !== undefined ? `[${status}]` : undefined)
  return `  ${id}${detail !== undefined ? ` ${detail}` : ""}`
}

export function lanePageLines(input: LanePageLinesInput | null | undefined): string[] {
  const lanes = Array.isArray(input?.lanes) ? input.lanes : []
  const backlog = Array.isArray(input?.backlog) ? input.backlog : []
  const receipts = Array.isArray(input?.receipts) ? input.receipts : []
  return [
    `Lanes (${lanes.length})`,
    ...(lanes.length > 0 ? lanes.map((lane) => lanePageLine(lane)) : ["  none"]),
    `Backlog (${backlog.length})`,
    ...(backlog.length > 0 ? backlog.map((item) => backlogPageLine(item)) : ["  none"]),
    `Receipts (${receipts.length})`,
    ...(receipts.length > 0 ? receipts.map((item) => receiptPageLine(item)) : ["  none"]),
  ]
}

function snapshotSubdir(dir: string, subdir: string): string {
  const candidate = join(dir, subdir)
  try {
    if (statSync(candidate).isDirectory()) return candidate
  } catch {
    // Fall through to reading the given directory directly.
  }
  return dir
}

/**
 * Normalize a single root or a candidate root list: nonblank strings only,
 * deduped preserving order. A single string keeps the historic behavior
 * exactly (the argument may be a dori root or a family directory itself).
 */
function snapshotRoots(input: string | readonly string[]): string[] {
  const list = typeof input === "string" ? [input] : input
  const roots: string[] = []
  for (const root of list) {
    if (typeof root !== "string" || root.trim().length === 0) continue
    if (!roots.includes(root)) roots.push(root)
  }
  return roots
}

/**
 * Per-family fallback across candidate roots: the first root whose family
 * subdirectory exists as a directory wins for that family. Returns
 * undefined when no candidate carries the family directory.
 */
function firstExistingFamilyDir(roots: readonly string[], family: string): string | undefined {
  for (const root of roots) {
    const candidate = join(root, family)
    if (isDirectory(candidate)) return candidate
  }
  return undefined
}

function familyDirForRoots(roots: readonly string[], family: string): string {
  const existing = firstExistingFamilyDir(roots, family)
  if (existing !== undefined) return existing
  const first = roots[0]
  if (first === undefined) return family
  return snapshotSubdir(first, family)
}

interface JsonFileRecord {
  stem: string
  raw: unknown
}

function readJsonRecordFiles(dir: string): JsonFileRecord[] {
  let names: string[]
  try {
    names = readdirSync(dir)
  } catch {
    return []
  }
  const records: JsonFileRecord[] = []
  for (const name of names.filter((entry) => entry.toLowerCase().endsWith(".json")).sort()) {
    let raw: unknown
    try {
      raw = JSON.parse(readFileSync(join(dir, name), "utf8")) as unknown
    } catch {
      continue
    }
    records.push({ stem: name.slice(0, -".json".length), raw })
  }
  return records
}

export function parseLaneSnapshot(raw: unknown, fallbackKey?: string): LaneSnapshot | undefined {
  if (!isRecord(raw)) return undefined
  const key = firstString(raw, "key") ?? nonEmptyString(fallbackKey)
  const status = firstString(raw, "status", "state")
  if (key === undefined || status === undefined) return undefined
  const snapshot: LaneSnapshot = { ...raw, key, status, nudgeCount: finiteCount(raw["nudgeCount"]) }
  const placement = firstString(raw, "placement")
  if (placement !== undefined) snapshot.placement = placement
  for (const field of ["sessionID", "taskID", "briefPath", "doneContract", "startupVerdict"] as const) {
    const value = firstString(raw, field)
    if (value !== undefined) snapshot[field] = value
  }
  for (const field of ["lastNudgeAt", "lastReportAt", "lastActivityAt", "createdAt", "updatedAt"] as const) {
    const value = finiteTimestamp(raw[field])
    if (value !== undefined) snapshot[field] = value
  }
  return snapshot
}

/**
 * Tolerant lane snapshot reader. The argument may be the dori root (with a
 * lanes/ subdirectory), the lanes directory itself, or an ordered candidate
 * root list (first root with a lanes/ directory wins). Missing directories
 * and corrupt files yield fewer rows, never a throw. Rows sort by key.
 */
export function parseLaneSnapshots(dir: string | readonly string[]): LaneSnapshot[] {
  const roots = snapshotRoots(dir)
  if (roots.length === 0) return []
  const lanesDir = familyDirForRoots(roots, "lanes")
  const byKey = new Map<string, LaneSnapshot>()
  for (const file of readJsonRecordFiles(lanesDir)) {
    const snapshot = parseLaneSnapshot(file.raw, file.stem)
    if (snapshot !== undefined && !byKey.has(snapshot.key)) byKey.set(snapshot.key, snapshot)
  }
  return [...byKey.values()].sort((a, b) => compareText(a.key, b.key))
}

export function parseBacklogSnapshot(raw: unknown, fallbackId?: string): BacklogSnapshot | undefined {
  if (!isRecord(raw)) return undefined
  const id = firstString(raw, "id", "key", "name") ?? nonEmptyString(fallbackId)
  if (id === undefined) return undefined
  const snapshot: BacklogSnapshot = { ...raw, id }
  const title = firstString(raw, "title", "summary", "subject")
  if (title !== undefined) snapshot.title = title
  const status = firstString(raw, "status", "state")
  if (status !== undefined) snapshot.status = status
  const laneKey = firstString(raw, "laneKey", "lane")
  if (laneKey !== undefined) snapshot.laneKey = laneKey
  const placement = firstString(raw, "placement")
  if (placement !== undefined) snapshot.placement = placement
  for (const field of ["createdAt", "updatedAt"] as const) {
    const value = finiteTimestamp(raw[field])
    if (value !== undefined) snapshot[field] = value
  }
  return snapshot
}

/**
 * Tolerant backlog reader: the dori root, its backlog/ directory, or an
 * ordered candidate root list (first root with a backlog/ directory wins).
 */
export function parseBacklogSnapshots(dir: string | readonly string[]): BacklogSnapshot[] {
  const roots = snapshotRoots(dir)
  if (roots.length === 0) return []
  const backlogDir = familyDirForRoots(roots, "backlog")
  const byId = new Map<string, BacklogSnapshot>()
  for (const file of readJsonRecordFiles(backlogDir)) {
    const snapshot = parseBacklogSnapshot(file.raw, file.stem)
    if (snapshot !== undefined && !byId.has(snapshot.id)) byId.set(snapshot.id, snapshot)
  }
  return [...byId.values()].sort((a, b) => compareText(a.id, b.id))
}

export function parseReceiptSnapshot(raw: unknown, fallbackId?: string): ReceiptSnapshot | undefined {
  if (!isRecord(raw)) return undefined
  const id = nonEmptyString(fallbackId) ?? firstString(raw, "id") ?? ""
  if (id === "") return undefined
  const at = id.indexOf("@")
  const filePr = at > 0 ? id.slice(0, at) : undefined
  const fileSha = at > 0 && at < id.length - 1 ? id.slice(at + 1) : undefined
  const prRaw = raw["pr"] ?? raw["prNumber"] ?? raw["number"]
  const pr =
    prRaw !== undefined && prRaw !== null && String(prRaw).trim() !== "" ? String(prRaw).trim() : filePr
  const sha = firstString(raw, "headSha", "sha", "head", "commit") ?? fileSha
  const snapshot: ReceiptSnapshot = { ...raw, id }
  if (pr !== undefined) snapshot.pr = pr
  if (sha !== undefined) snapshot.sha = sha
  const verdict = firstString(raw, "verdict", "decision", "result")
  if (verdict !== undefined) snapshot.verdict = verdict
  const status = firstString(raw, "status", "state")
  if (status !== undefined) snapshot.status = status
  const laneKey = firstString(raw, "laneKey", "lane")
  if (laneKey !== undefined) snapshot.laneKey = laneKey
  return snapshot
}

/**
 * Tolerant receipt reader: the dori root, its receipts/ directory, or an
 * ordered candidate root list (first root with a receipts/ directory
 * wins). Filenames are <pr>@<sha>.json.
 */
export function parseReceiptSnapshots(dir: string | readonly string[]): ReceiptSnapshot[] {
  const roots = snapshotRoots(dir)
  if (roots.length === 0) return []
  const receiptsDir = familyDirForRoots(roots, "receipts")
  const byId = new Map<string, ReceiptSnapshot>()
  for (const file of readJsonRecordFiles(receiptsDir)) {
    const snapshot = parseReceiptSnapshot(file.raw, file.stem)
    if (snapshot !== undefined && !byId.has(snapshot.id)) byId.set(snapshot.id, snapshot)
  }
  return [...byId.values()].sort((a, b) => compareText(a.id, b.id))
}

export function parseGuardState(raw: unknown): string | undefined {
  if (!isRecord(raw)) return undefined
  return firstString(raw, "state", "status", "guard")
}

/**
 * Legacy guard snapshot reader, kept as the fallback for
 * readLiveGuardState: guard.json state/status/guard wins, else a duty stop
 * marker reads as "stopped", else undefined (the footer part is omitted).
 * Nothing in the watchers writes guard.json any more, so the footer wiring
 * derives its guard state from live signals instead (see below).
 */
function readGuardStateFromRoot(doriRoot: string): string | undefined {
  try {
    const raw = JSON.parse(readFileSync(join(doriRoot, "guard.json"), "utf8")) as unknown
    const state = parseGuardState(raw)
    if (state !== undefined) return state
  } catch {
    // No guard snapshot: fall through to the duty stop marker.
  }
  try {
    statSync(join(doriRoot, "duty", "stop.json"))
    return "stopped"
  } catch {
    return undefined
  }
}

/**
 * Guard state from a dori root or an ordered candidate root list: the
 * first root yielding a guard state wins, per family.
 */
export function readGuardState(doriRoot: string | readonly string[]): string | undefined {
  for (const root of snapshotRoots(doriRoot)) {
    const state = readGuardStateFromRoot(root)
    if (state !== undefined) return state
  }
  return undefined
}

// Live guard derivation for the footer. This mirrors the host guard in
// src/features/dori-watchers.ts (canLaunch) at the default thresholds:
// loadavg1m strictly above cpuCount x 1.5 blocks, a MemAvailable ratio
// strictly below 0.10 blocks, and an unreadable probe never blocks. The
// TUI bundle deliberately imports no feature modules (every file under
// src/tui/ reaches only kernel/paths and local helpers), so the two /proc
// reads are mirrored here instead of importing canLaunch, which would pull
// the lane store, backlog, and spawn machinery into the TUI bundle. The
// mirror covers the load and memory probes only; canLaunch also checks
// free disk, which the footer does not surface.

export interface FooterGuardProbes {
  /** 1-minute load average. Default: first field of /proc/loadavg. */
  loadavg?: () => number | undefined
  /** MemAvailable / MemTotal ratio. Default: parsed /proc/meminfo. */
  memFree?: () => number | undefined
  /** CPU count for the load limit. Default: os.cpus().length. */
  cpuCount?: () => number | undefined
}

export interface FooterGuardThresholds {
  loadPerCpu?: number
  memAvailableRatioMin?: number
}

export const FOOTER_GUARD_THRESHOLDS = {
  loadPerCpu: 1.5,
  memAvailableRatioMin: 0.1,
} as const

function guardProbeValue(probe: (() => number | undefined) | undefined): number | undefined {
  if (probe === undefined) return undefined
  try {
    const value = probe()
    return typeof value === "number" && Number.isFinite(value) && value >= 0 ? value : undefined
  } catch {
    return undefined
  }
}

function readLoadavg1mFromProc(): number | undefined {
  try {
    const first = readFileSync("/proc/loadavg", "utf8").split(/\s+/)[0]
    const value = first !== undefined ? Number.parseFloat(first) : Number.NaN
    return Number.isFinite(value) && value >= 0 ? value : undefined
  } catch {
    return undefined
  }
}

function readMemAvailableRatioFromProc(): number | undefined {
  try {
    const text = readFileSync("/proc/meminfo", "utf8")
    let available: number | undefined
    let total: number | undefined
    for (const line of text.split("\n")) {
      const match = /^(MemAvailable|MemTotal):\s+(\d+)\s*kB/.exec(line.trim())
      if (match === null) continue
      const kb = Number.parseInt(match[2] ?? "", 10)
      if (!Number.isFinite(kb)) continue
      if (match[1] === "MemAvailable") available = kb
      else total = kb
    }
    if (available === undefined || total === undefined || total <= 0) return undefined
    const ratio = available / total
    return ratio >= 0 && ratio <= 1 ? ratio : undefined
  } catch {
    return undefined
  }
}

function defaultCpuCount(): number | undefined {
  try {
    const count = cpus().length
    return count > 0 ? count : undefined
  } catch {
    return undefined
  }
}

function guardThreshold(value: unknown, fallback: number): number {
  return typeof value === "number" && Number.isFinite(value) && value > 0 ? value : fallback
}

export interface DeriveGuardStateInput {
  /** Duty kill-switch stop file present; wins over every probe. */
  stopped?: boolean
  /**
   * Probe source. Undefined reads the real /proc sources; null means no
   * probe source at all (every probe unavailable), mirroring canLaunch. A
   * provided object is the complete source except cpuCount, which falls
   * back to os.cpus().
   */
  probes?: FooterGuardProbes | null
  thresholds?: FooterGuardThresholds
}

/**
 * Pure live guard derivation for the footer line. The duty stop marker
 * wins ("stopped"); next, a probe breach reads "blocked: load",
 * "blocked: mem", or "blocked: load,mem"; both probes readable and inside
 * the limits reads "steady". When a needed probe is unavailable and
 * nothing breaches, the result is undefined so the footer omits the guard
 * part rather than claiming a steady state it cannot see.
 */
export function deriveGuardState(input: DeriveGuardStateInput | null | undefined): string | undefined {
  const record: DeriveGuardStateInput = isRecord(input) ? input : {}
  if (record.stopped === true) return "stopped"
  const loadPerCpu = guardThreshold(record.thresholds?.loadPerCpu, FOOTER_GUARD_THRESHOLDS.loadPerCpu)
  const memAvailableRatioMin = guardThreshold(
    record.thresholds?.memAvailableRatioMin,
    FOOTER_GUARD_THRESHOLDS.memAvailableRatioMin,
  )
  let loadavg: number | undefined
  let memFree: number | undefined
  let cpuCount: number | undefined
  if (record.probes === null) {
    // No probe source: both probes stay unavailable.
  } else if (record.probes !== undefined) {
    loadavg = guardProbeValue(record.probes.loadavg)
    memFree = guardProbeValue(record.probes.memFree)
    cpuCount = guardProbeValue(record.probes.cpuCount) ?? defaultCpuCount()
  } else {
    loadavg = readLoadavg1mFromProc()
    memFree = readMemAvailableRatioFromProc()
    cpuCount = defaultCpuCount()
  }
  const cpuResolved = cpuCount !== undefined && cpuCount > 0 ? cpuCount : 1
  const breaches: string[] = []
  if (loadavg !== undefined && loadavg > cpuResolved * loadPerCpu) breaches.push("load")
  if (memFree !== undefined && memFree <= 1 && memFree < memAvailableRatioMin) breaches.push("mem")
  if (breaches.length > 0) return `blocked: ${breaches.join(",")}`
  if (loadavg === undefined || memFree === undefined || memFree > 1) return undefined
  return "steady"
}

/**
 * Live guard state for the footer, read tolerantly from the dori root or
 * an ordered candidate root list: a duty stop marker under any candidate
 * wins ("stopped"), then the live probe derivation (blocked / steady),
 * then the first guard.json snapshot in candidate order as a fallback when
 * the probes are unavailable, else undefined (part omitted).
 */
export function readLiveGuardState(
  doriRoot: string | readonly string[],
  probes?: FooterGuardProbes | null,
  thresholds?: FooterGuardThresholds,
): string | undefined {
  const roots = snapshotRoots(doriRoot)
  if (roots.length === 0) return undefined
  let stopped = false
  for (const root of roots) {
    try {
      statSync(join(root, "duty", "stop.json"))
      stopped = true
      break
    } catch {
      // No stop marker under this candidate: keep looking.
    }
  }
  const live = deriveGuardState({ stopped, probes, thresholds })
  if (live !== undefined) return live
  for (const root of roots) {
    try {
      const raw = JSON.parse(readFileSync(join(root, "guard.json"), "utf8")) as unknown
      const state = parseGuardState(raw)
      if (state !== undefined) return state
    } catch {
      // No guard snapshot under this candidate: try the next root.
    }
  }
  return undefined
}

// Hourly loop run summary for the footer. Run records are written by the
// hourly tick to <doriRoot>/loop/runs/<iso-ts>.json with shape
// { startedAt, finishedAt, stages: [{ name, status, ... }], counts, ... }.

export interface LoopRunSummaryOptions {
  /** Epoch ms the age is measured against. Default: Date.now. */
  now?: number
  /** File mtime fallback when the record carries no finished/started time. */
  mtimeMs?: number
}

/** Short age suffix for a loop run: "45s", "12m", "3h", "2d". */
export function formatLoopAge(ageMs: unknown): string {
  const ms = typeof ageMs === "number" && Number.isFinite(ageMs) && ageMs > 0 ? ageMs : 0
  if (ms < 60_000) return `${Math.floor(ms / 1_000)}s`
  if (ms < 3_600_000) return `${Math.floor(ms / 60_000)}m`
  if (ms < 86_400_000) return `${Math.floor(ms / 3_600_000)}h`
  return `${Math.floor(ms / 86_400_000)}d`
}

/**
 * One-line loop summary from a run record, or undefined when the record
 * carries no stages (the footer then omits the loop part). Format:
 * "loop: <ok>/<total> ok <age>", where ok counts stages whose status is
 * exactly "ok" (due, skipped, and failed stages are not ok) and age comes
 * from finishedAt, else startedAt, else the file mtime, else omitted.
 */
export function parseLoopRunSummary(raw: unknown, options: LoopRunSummaryOptions = {}): string | undefined {
  if (!isRecord(raw)) return undefined
  const stages = raw["stages"]
  if (!Array.isArray(stages) || stages.length === 0) return undefined
  let ok = 0
  for (const stage of stages) {
    if (isRecord(stage) && nonEmptyString(stage["status"]) === "ok") ok += 1
  }
  const base = `loop: ${ok}/${stages.length} ok`
  const at = finiteTimestamp(raw["finishedAt"]) ?? finiteTimestamp(raw["startedAt"]) ?? finiteTimestamp(options.mtimeMs)
  if (at === undefined) return base
  const now =
    typeof options.now === "number" && Number.isFinite(options.now) && options.now >= 0 ? options.now : Date.now()
  return `${base} ${formatLoopAge(now - at)}`
}

function loopRunsDirCandidates(dir: string): string[] {
  const candidates: string[] = []
  if (basename(dir) === "runs") candidates.push(dir)
  candidates.push(join(dir, "loop", "runs"), join(dir, "runs"))
  return [...new Set(candidates)]
}

function isDirectory(path: string): boolean {
  try {
    return statSync(path).isDirectory()
  } catch {
    return false
  }
}

/**
 * Loop summary from the newest run record under a dori root (also accepts
 * the loop directory or the runs directory itself). Candidates rank by
 * file mtime, newest first (name breaks ties, descending); corrupt files
 * and records without stages are skipped, so the newest readable record
 * wins. Missing directories yield undefined, never a throw.
 */
function readLoopSummaryFromRoot(doriRoot: string, options: LoopRunSummaryOptions = {}): string | undefined {
  let runsDir: string | undefined
  for (const candidate of loopRunsDirCandidates(doriRoot)) {
    if (isDirectory(candidate)) {
      runsDir = candidate
      break
    }
  }
  if (runsDir === undefined) return undefined
  let names: string[]
  try {
    names = readdirSync(runsDir).filter((name) => name.toLowerCase().endsWith(".json"))
  } catch {
    return undefined
  }
  const decorated: Array<{ name: string; mtimeMs: number }> = []
  for (const name of names) {
    try {
      decorated.push({ name, mtimeMs: statSync(join(runsDir, name)).mtimeMs })
    } catch {
      // A file vanishing between listing and stat is simply skipped.
    }
  }
  decorated.sort((a, b) => (a.mtimeMs !== b.mtimeMs ? b.mtimeMs - a.mtimeMs : compareText(b.name, a.name)))
  for (const entry of decorated) {
    let raw: unknown
    try {
      raw = JSON.parse(readFileSync(join(runsDir, entry.name), "utf8")) as unknown
    } catch {
      continue
    }
    const summary = parseLoopRunSummary(raw, { now: options.now, mtimeMs: entry.mtimeMs })
    if (summary !== undefined) return summary
  }
  return undefined
}

/**
 * Loop summary from a dori root or an ordered candidate root list: the
 * first root yielding a readable run summary wins, per family.
 */
export function readLoopSummary(
  doriRoot: string | readonly string[],
  options: LoopRunSummaryOptions = {},
): string | undefined {
  for (const root of snapshotRoots(doriRoot)) {
    const summary = readLoopSummaryFromRoot(root, options)
    if (summary !== undefined) return summary
  }
  return undefined
}

function defaultAgentDirFor(env: NodeJS.ProcessEnv | undefined): string | undefined {
  try {
    return env !== undefined ? canonicalAgentDir(env) : canonicalAgentDir()
  } catch {
    try {
      return canonicalAgentDir({})
    } catch {
      return undefined
    }
  }
}

/**
 * Candidate dori roots in read order, deduped preserving order:
 *   (a) the explicit doriDir option,
 *   (b) <dataDir option>/dori,
 *   (c) <resolvePortDataDir>/dori, where the port data directory follows
 *       the frozen kernel resolver (src/kernel/paths.ts): the agent-dir
 *       trio env keeps <agentDir>/opencode-port, otherwise the OpenCode
 *       data root (<XDG_DATA_HOME or ~/.local/share>/opencode/omo-port),
 *   (d) the legacy <agentDir>/opencode-port/dori.
 * The agent directory feeding (c) and (d) is the agentDir option when
 * given, else the pagesDir-derived base (pagesDir is <agentDir>/pages in
 * the host layout), else canonicalAgentDir(env). Candidate (c) honors the
 * trio inside resolvePortDataDir itself: with a trio variable set it
 * resolves to the same directory as (d) and dedupe collapses the pair.
 */
export function resolveDoriSnapshotRoots(options: ResolveDoriSnapshotDirsOptions = {}): string[] {
  const candidates: string[] = []
  const push = (candidate: string | undefined): void => {
    if (candidate === undefined || candidate.trim().length === 0) return
    if (!candidates.includes(candidate)) candidates.push(candidate)
  }
  const doriDir = nonEmptyString(options.doriDir)
  if (doriDir !== undefined) push(doriDir)
  const dataDir = nonEmptyString(options.dataDir)
  if (dataDir !== undefined) push(join(dataDir, "dori"))
  const agentDir = nonEmptyString(options.agentDir)
  const pagesDir = nonEmptyString(options.pagesDir)
  const pagesBase =
    pagesDir !== undefined ? (basename(pagesDir) === "pages" ? dirname(pagesDir) : pagesDir) : undefined
  const derivedAgentDir = agentDir ?? pagesBase ?? defaultAgentDirFor(options.env)
  if (derivedAgentDir !== undefined) {
    try {
      push(join(resolvePortDataDir({ env: options.env, agentDir: derivedAgentDir }), "dori"))
    } catch {
      // The legacy candidate below still applies when the kernel resolver fails.
    }
    push(join(derivedAgentDir, "opencode-port", "dori"))
  }
  if (candidates.length === 0) {
    push(join(canonicalAgentDir({}), "opencode-port", "dori"))
  }
  return candidates
}

/**
 * Snapshot directories for the TUI lane surfaces. root is the first
 * candidate root; each family directory resolves to the first candidate
 * carrying that family directory on disk, falling back to root when none
 * does. Readers handed roots re-resolve the per-family choice on every
 * read, so data appearing under a new root after setup is picked up.
 */
export function resolveDoriSnapshotDirs(options: ResolveDoriSnapshotDirsOptions = {}): DoriSnapshotDirs {
  const roots = resolveDoriSnapshotRoots(options)
  const root = roots[0] ?? join(canonicalAgentDir({}), "opencode-port", "dori")
  const familyDir = (family: string): string => firstExistingFamilyDir(roots, family) ?? join(root, family)
  return {
    root,
    roots,
    candidates: roots,
    lanesDir: familyDir("lanes"),
    backlogDir: familyDir("backlog"),
    receiptsDir: familyDir("receipts"),
    inboxDir: familyDir("inbox"),
  }
}

export interface DoriSnapshots {
  lanes: LaneSnapshot[]
  backlog: BacklogSnapshot[]
  receipts: ReceiptSnapshot[]
}

/**
 * Read every lane snapshot family under a dori root, tolerantly. With an
 * ordered candidate root list each family resolves per-family (first root
 * carrying that family directory wins).
 */
export function readDoriSnapshots(doriRoot: string | readonly string[]): DoriSnapshots {
  return {
    lanes: parseLaneSnapshots(doriRoot),
    backlog: parseBacklogSnapshots(doriRoot),
    receipts: parseReceiptSnapshots(doriRoot),
  }
}

export interface LaneBoardProps {
  groups?: LaneBoardGroups | Partial<Record<LaneBoardGroupName, readonly LaneRecordLike[]>> | null
  lanes?: readonly LaneRecordLike[] | null
  counts?: Partial<LaneBoardCounts> | null
  driftBanner?: string | null
  queuedCount?: number
  heldCount?: number
  maxPerGroup?: number
}

export function LaneBoard(props: LaneBoardProps) {
  const options: LaneBoardLineOptions = {
    driftBanner: props.driftBanner ?? null,
    queuedCount: props.queuedCount,
    heldCount: props.heldCount,
    maxPerGroup: props.maxPerGroup,
  }
  let lines: string[]
  if (props.groups) {
    lines = laneBoardLines(props.groups, options)
  } else if (props.lanes) {
    lines = laneBoardLines(laneBoardGroups(props.lanes), options)
  } else if (props.counts) {
    lines = laneBoardCountLines(props.counts, options)
  } else {
    lines = laneBoardLines(emptyLaneBoardGroups(), options)
  }
  return (
    <box title="Lanes" flexDirection="column">
      {lines.map((line) => (
        <text>{line}</text>
      ))}
    </box>
  )
}

export interface LaneFooterStatusProps extends FooterLaneLineInput {
  line?: string
}

export function LaneFooterStatus(props: LaneFooterStatusProps) {
  const line = props.line !== undefined ? props.line : footerLaneLine(props)
  if (!line) {
    return (
      <Show when={false}>
        <text> </text>
      </Show>
    )
  }
  return <text>{line}</text>
}

export interface OmoLanesPageProps extends LanePageLinesInput {
  onClose?: () => void
}

export function OmoLanesPage(props: OmoLanesPageProps) {
  const lines = lanePageLines(props)
  return (
    <box title="OMO lanes" flexDirection="column">
      {lines.map((line) => (
        <text>{line}</text>
      ))}
      {props.onClose ? <text onMouseDown={props.onClose}>[x] close</text> : null}
    </box>
  )
}
