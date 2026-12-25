import { randomUUID } from "node:crypto"
import {
  closeSync,
  existsSync,
  fsyncSync,
  mkdirSync,
  openSync,
  readdirSync,
  readFileSync,
  renameSync,
  rmSync,
  writeSync,
} from "node:fs"
import { dirname, join } from "node:path"
import { atomicWriteJson, DoriSdkError, readJsonSafe } from "../kernel/dori-helpers.ts"
import { LANE_PLACEMENTS } from "./dori-lane-store.ts"

// Pure file store for the dori backlog (DORI-COMPAT-PLAN 2.2 dori-watchers
// state row, 2.4 hourly-loop row, 3.4 W3b backlog part, 7 W3b exit). No tools
// and no microlith registration live here; the dori-watchers lane consumes
// this module through ctx.dataDir joined with "dori".
//
// The dataDir argument is the dori store root. Callers pass the canonical
// dataDir joined with "dori" so state lands at <dataDir>/dori/... in
// production, and a tmpdir directly in tests. Layout under the store root:
//   backlog/<id>.json   backlog item record (atomic JSON, source of truth)
//   backlog/<id>.md     markdown sidecar (title heading plus body)
// Write order for one item: the .md sidecar is written first (best effort,
// atomically), then the .json record. A failure between the two leaves an
// orphan .md that reads ignore, because the .json is the source of truth and
// the .md is a human readable mirror. Reads never consult the .md.
//
// Ids are deterministic given the injected clock: blg-<yyyymmdd>-<seq6>,
// where the date is the UTC date of now and seq6 is a zero padded sequence
// starting after the highest sequence already on disk for that date. File
// existence is the uniqueness mechanism, so repeated adds under the same
// injected now still receive distinct ids.
//
// Placement uses the canonical LANE_PLACEMENTS names from dori-lane-store
// ("web", "app:vault", "app:bridge", "app:confirm", "none"). An item needs
// placement when its placement is "none" or is not a canonical name at all
// (a missing or bogus stored value). Such items are stored with placement
// "none" and listed in the needsPlacement bucket. In particular, a
// "Placement:" line in an imported gh issue body whose value is not
// canonical stores "none" and lands in needsPlacement, as does a missing
// Placement line. Stored records read back through the same normalization:
// a non-canonical placement string becomes "none" on read.

export const BACKLOG_STATUSES = ["candidate", "decided", "dropped", "imported"] as const

export type BacklogStatus = (typeof BACKLOG_STATUSES)[number]

export type BacklogSource = { type: "gh-issue"; number: number } | { type: "manual" }

export interface BacklogItem {
  id: string
  title: string
  body: string
  placement: string
  status: BacklogStatus
  source?: BacklogSource
  decision?: string
  createdAt: number
  updatedAt: number
}

export interface BacklogStoreOptions {
  /** Epoch milliseconds used instead of Date.now() for stamps and ids. */
  now?: number
}

export interface AddBacklogInput {
  title: string
  body?: string
  placement?: string
  /** Epoch milliseconds override; the options argument now wins when both are given. */
  now?: number
}

export interface BacklogListOptions {
  /** Exact placement filter against the stored (normalized) placement. */
  placement?: string
  status?: BacklogStatus
  /** When true, items contains only the needsPlacement bucket. */
  needsPlacementOnly?: boolean
}

export interface BacklogListResult {
  items: BacklogItem[]
  needsPlacement: BacklogItem[]
  corruptCount: number
}

export interface GhIssueInput {
  number: number
  title: string
  body?: string
}

export interface ImportFromGhIssuesResult {
  added: BacklogItem[]
  skippedExisting: BacklogItem[]
  /** Added and skippedExisting items that need placement, in input order. */
  needsPlacement: BacklogItem[]
}

// Same line grammar as the lane placement gate in dori-lanes: the first
// column zero Placement line governs.
export const BACKLOG_PLACEMENT_LINE_PATTERN = /^Placement:\s*(\S+)\s*$/m

export const BACKLOG_ID_PATTERN = /^blg-\d{8}-\d{6,}$/

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value)
}

function usageError(message: string, hint: string): DoriSdkError {
  return new DoriSdkError("usage", message, { hint })
}

function requireDataDir(dataDir: string): string {
  if (typeof dataDir !== "string" || dataDir.trim() === "") {
    throw usageError("backlog store requires a non-empty dataDir", "Pass the dori store root directory.")
  }
  return dataDir
}

function resolveNow(value: number | undefined, field: string): number {
  if (value === undefined) return Date.now()
  if (typeof value !== "number" || !Number.isFinite(value) || value < 0) {
    throw usageError(`${field} must be a finite epoch-millisecond number >= 0`, `Pass ${field} as epoch milliseconds.`)
  }
  return value
}

function isBacklogStatus(value: unknown): value is BacklogStatus {
  return typeof value === "string" && (BACKLOG_STATUSES as readonly string[]).includes(value)
}

export function isCanonicalPlacement(value: unknown): value is string {
  return typeof value === "string" && (LANE_PLACEMENTS as readonly string[]).includes(value)
}

/** True when the item placement is "none" or not a canonical placement name. */
export function isNeedsPlacement(item: Pick<BacklogItem, "placement">): boolean {
  return !isCanonicalPlacement(item.placement) || item.placement === "none"
}

function normalizePlacement(value: unknown): string {
  if (typeof value !== "string") return "none"
  const trimmed = value.trim()
  return isCanonicalPlacement(trimmed) ? trimmed : "none"
}

/**
 * Extracts the placement from a body: the value of the first Placement line
 * when it is a canonical placement name, otherwise "none" (missing line or
 * non-canonical value both need placement).
 */
export function extractPlacementFromBody(body?: string): string {
  if (typeof body !== "string" || body === "") return "none"
  const match = BACKLOG_PLACEMENT_LINE_PATTERN.exec(body)
  if (match === null) return "none"
  return normalizePlacement(match[1] ?? "")
}

export function isValidBacklogId(id: unknown): id is string {
  return typeof id === "string" && BACKLOG_ID_PATTERN.test(id)
}

export function validateBacklogId(id: unknown): string {
  if (typeof id !== "string" || id === "") {
    throw usageError("backlog id must be a non-empty string", "Pass a backlog id such as blg-20261213-000001.")
  }
  if (!BACKLOG_ID_PATTERN.test(id)) {
    throw usageError(
      `invalid backlog id "${id}"`,
      "Pass a backlog id in the form blg-<yyyymmdd>-<seq6>, with no path separators.",
    )
  }
  return id
}

export function backlogDir(dataDir: string): string {
  return join(requireDataDir(dataDir), "backlog")
}

export function backlogFilePath(dataDir: string, id: string): string {
  return join(backlogDir(dataDir), `${validateBacklogId(id)}.json`)
}

export function backlogMdPath(dataDir: string, id: string): string {
  return join(backlogDir(dataDir), `${validateBacklogId(id)}.md`)
}

function cloneItem(item: BacklogItem): BacklogItem {
  return item.source !== undefined ? { ...item, source: { ...item.source } } : { ...item }
}

function optionalString(value: unknown): string | undefined {
  return typeof value === "string" && value !== "" ? value : undefined
}

function finiteNumber(value: unknown, fallback: number): number {
  return typeof value === "number" && Number.isFinite(value) && value >= 0 ? value : fallback
}

function parseSource(raw: unknown): BacklogSource | undefined {
  if (!isRecord(raw)) return undefined
  if (raw["type"] === "manual") return { type: "manual" }
  if (raw["type"] === "gh-issue") {
    const number = raw["number"]
    if (typeof number === "number" && Number.isInteger(number) && number >= 0) {
      return { type: "gh-issue", number }
    }
  }
  return undefined
}

function parseBacklogRecord(raw: unknown, expectedId: string): BacklogItem | undefined {
  if (!isRecord(raw)) return undefined
  if (raw["id"] !== expectedId) return undefined
  const title = optionalString(raw["title"])
  if (title === undefined || title.trim() === "") return undefined
  if (!isBacklogStatus(raw["status"])) return undefined
  if (raw["body"] !== undefined && typeof raw["body"] !== "string") return undefined
  const createdAt = finiteNumber(raw["createdAt"], 0)
  const item: BacklogItem = {
    id: expectedId,
    title,
    body: typeof raw["body"] === "string" ? raw["body"] : "",
    placement: normalizePlacement(raw["placement"]),
    status: raw["status"],
    createdAt,
    updatedAt: finiteNumber(raw["updatedAt"], createdAt),
  }
  const source = parseSource(raw["source"])
  if (source !== undefined) item.source = source
  const decision = optionalString(raw["decision"])
  if (decision !== undefined) item.decision = decision
  return item
}

function atomicWriteText(path: string, content: string): void {
  mkdirSync(dirname(path), { recursive: true })
  const tmpPath = `${path}.tmp-${process.pid}-${randomUUID()}`
  try {
    const fd = openSync(tmpPath, "w", 0o644)
    try {
      writeSync(fd, content)
      fsyncSync(fd)
    } finally {
      closeSync(fd)
    }
    renameSync(tmpPath, path)
  } catch (err) {
    rmSync(tmpPath, { force: true })
    throw err
  }
}

function markdownSidecar(item: BacklogItem): string {
  const body = item.body === "" ? "" : item.body.endsWith("\n") ? item.body : `${item.body}\n`
  return body === "" ? `# ${item.title}\n` : `# ${item.title}\n\n${body}`
}

function writeMarkdownSidecarBestEffort(dataDir: string, item: BacklogItem): boolean {
  try {
    atomicWriteText(backlogMdPath(dataDir, item.id), markdownSidecar(item))
    return true
  } catch {
    return false
  }
}

function persistBacklogItem(dataDir: string, item: BacklogItem): void {
  // Md first, then json: the json is the source of truth, so a failure after
  // the md write still reads consistently (md-only orphans are ignored).
  writeMarkdownSidecarBestEffort(dataDir, item)
  atomicWriteJson(backlogFilePath(dataDir, item.id), item)
}

function dateStamp(now: number): string {
  return new Date(now).toISOString().slice(0, 10).replaceAll("-", "")
}

function nextBacklogId(dataDir: string, now: number): string {
  const stamp = dateStamp(now)
  const prefix = `blg-${stamp}-`
  let seq = 1
  let names: string[] = []
  try {
    names = readdirSync(backlogDir(dataDir))
  } catch {
    names = []
  }
  for (const name of names) {
    if (!name.startsWith(prefix) || !name.endsWith(".json")) continue
    const digits = name.slice(prefix.length, -".json".length)
    if (!/^\d+$/.test(digits)) continue
    const existing = Number.parseInt(digits, 10)
    if (Number.isFinite(existing) && existing >= seq) seq = existing + 1
  }
  for (;;) {
    const id = `${prefix}${String(seq).padStart(6, "0")}`
    if (!existsSync(backlogFilePath(dataDir, id))) return id
    seq += 1
  }
}

function validateTitle(value: unknown, field: string): string {
  if (typeof value !== "string" || value.trim() === "") {
    throw usageError(`${field} must be a non-empty string`, `Pass ${field} as the non-empty backlog title.`)
  }
  if (value.includes("\n") || value.includes("\r") || value.includes("\0")) {
    throw usageError(`${field} must be a single line`, `Pass ${field} without line breaks so the markdown heading stays one line.`)
  }
  return value.trim()
}

function validateBody(value: unknown, field: string): string {
  if (value === undefined) return ""
  if (typeof value !== "string") {
    throw usageError(`${field} must be a string when given`, `Pass ${field} as text, or omit it.`)
  }
  return value
}

function validatePlacementInput(value: unknown): string {
  if (value === undefined) return "none"
  if (typeof value !== "string") {
    throw usageError("placement must be a string when given", "Pass placement as a canonical placement name, or omit it.")
  }
  if (value.trim() === "") return "none"
  return normalizePlacement(value)
}

function createBacklogItem(
  dataDir: string,
  input: { title: string; body: string; placement: string; status: BacklogStatus; source: BacklogSource },
  now: number,
): BacklogItem {
  const item: BacklogItem = {
    id: nextBacklogId(dataDir, now),
    title: input.title,
    body: input.body,
    placement: input.placement,
    status: input.status,
    source: input.source,
    createdAt: now,
    updatedAt: now,
  }
  persistBacklogItem(dataDir, item)
  return cloneItem(item)
}

export function addBacklog(dataDir: string, input: AddBacklogInput, options?: BacklogStoreOptions): BacklogItem {
  requireDataDir(dataDir)
  if (!isRecord(input)) {
    throw usageError("addBacklog requires an input object", "Pass { title, body?, placement? } as the backlog input.")
  }
  const title = validateTitle(input["title"], "title")
  const body = validateBody(input["body"], "body")
  const placement = validatePlacementInput(input["placement"])
  const now = resolveNow(options?.now ?? input["now"], "now")
  return createBacklogItem(dataDir, { title, body, placement, status: "candidate", source: { type: "manual" } }, now)
}

export function getBacklog(dataDir: string, id: string): BacklogItem | undefined {
  const validId = validateBacklogId(id)
  const raw = readJsonSafe<unknown>(backlogFilePath(dataDir, validId))
  if (raw === undefined) return undefined
  const item = parseBacklogRecord(raw, validId)
  return item === undefined ? undefined : cloneItem(item)
}

function requireBacklog(dataDir: string, id: string): BacklogItem {
  const validId = validateBacklogId(id)
  const item = getBacklog(dataDir, validId)
  if (item === undefined) {
    throw new DoriSdkError("not_found", `backlog item not found: ${validId}`, {
      code: "backlog_not_found",
      hint: "List the backlog first, or check the backlog id.",
      details: { id: validId },
    })
  }
  return item
}

function compareItems(a: BacklogItem, b: BacklogItem): number {
  if (a.createdAt !== b.createdAt) return a.createdAt - b.createdAt
  return a.id < b.id ? -1 : a.id > b.id ? 1 : 0
}

export function listBacklog(dataDir: string, options?: BacklogListOptions): BacklogListResult {
  requireDataDir(dataDir)
  const opts: BacklogListOptions = options ?? {}
  if (opts.status !== undefined && !isBacklogStatus(opts.status)) {
    throw usageError(`invalid backlog status filter "${String(opts.status)}"`, `Pass one of: ${BACKLOG_STATUSES.join(", ")}.`)
  }
  if (opts.placement !== undefined && typeof opts.placement !== "string") {
    throw usageError("placement filter must be a string when given", "Pass placement as a canonical placement name, or omit it.")
  }
  const placementFilter = typeof opts.placement === "string" && opts.placement.trim() !== "" ? opts.placement.trim() : undefined
  const dir = backlogDir(dataDir)
  let names: string[]
  try {
    names = readdirSync(dir)
  } catch {
    return { items: [], needsPlacement: [], corruptCount: 0 }
  }
  const all: BacklogItem[] = []
  let corruptCount = 0
  for (const name of names.filter((entry) => entry.endsWith(".json")).sort()) {
    const id = name.slice(0, -".json".length)
    if (!isValidBacklogId(id)) {
      corruptCount += 1
      continue
    }
    const item = getBacklog(dataDir, id)
    if (item === undefined) {
      corruptCount += 1
      continue
    }
    all.push(item)
  }
  all.sort(compareItems)
  const filtered = all.filter(
    (item) =>
      (opts.status === undefined || item.status === opts.status) &&
      (placementFilter === undefined || item.placement === placementFilter),
  )
  const needsPlacement = filtered.filter(isNeedsPlacement).map(cloneItem)
  const items = (opts.needsPlacementOnly === true ? needsPlacement : filtered).map(cloneItem)
  return { items, needsPlacement, corruptCount }
}

function wrongStateError(item: BacklogItem, verb: string, allowedFrom: readonly BacklogStatus[]): DoriSdkError {
  return new DoriSdkError("wrong_state", `backlog item ${item.id} cannot ${verb} from status "${item.status}"`, {
    code: "backlog_wrong_state",
    hint: `Only a backlog item in status ${allowedFrom.join(" or ")} can ${verb}.`,
    details: { id: item.id, status: item.status },
  })
}

export function decideBacklog(dataDir: string, id: string, decision: string, options?: BacklogStoreOptions): BacklogItem {
  requireDataDir(dataDir)
  if (typeof decision !== "string" || decision.trim() === "") {
    throw usageError("decision must be a non-empty string", "Pass the decision text to record on the backlog item.")
  }
  const current = requireBacklog(dataDir, id)
  if (current.status !== "candidate" && current.status !== "imported") {
    throw wrongStateError(current, "be decided", ["candidate", "imported"])
  }
  const updated: BacklogItem = {
    ...current,
    status: "decided",
    decision: decision.trim(),
    updatedAt: resolveNow(options?.now, "now"),
  }
  persistBacklogItem(dataDir, updated)
  return cloneItem(updated)
}

export function dropBacklog(dataDir: string, id: string, options?: BacklogStoreOptions): BacklogItem {
  requireDataDir(dataDir)
  const current = requireBacklog(dataDir, id)
  if (current.status === "dropped") {
    throw wrongStateError(current, "be dropped", ["candidate", "imported", "decided"])
  }
  const updated: BacklogItem = {
    ...current,
    status: "dropped",
    updatedAt: resolveNow(options?.now, "now"),
  }
  persistBacklogItem(dataDir, updated)
  return cloneItem(updated)
}

export function importFromGhIssues(
  dataDir: string,
  issues: readonly GhIssueInput[],
  options?: BacklogStoreOptions,
): ImportFromGhIssuesResult {
  requireDataDir(dataDir)
  if (!Array.isArray(issues)) {
    throw usageError("importFromGhIssues requires an array of gh issues", "Pass issues as { number, title, body? } entries.")
  }
  const now = resolveNow(options?.now, "now")
  const existingByNumber = new Map<number, BacklogItem>()
  for (const item of listBacklog(dataDir).items) {
    if (item.source?.type === "gh-issue" && !existingByNumber.has(item.source.number)) {
      existingByNumber.set(item.source.number, item)
    }
  }
  const added: BacklogItem[] = []
  const skippedExisting: BacklogItem[] = []
  const needsPlacement: BacklogItem[] = []
  for (const [index, issue] of issues.entries()) {
    if (!isRecord(issue)) {
      throw usageError(`issues[${index}] must be an object`, "Pass each issue as { number, title, body? }.")
    }
    const number = issue["number"]
    if (typeof number !== "number" || !Number.isInteger(number) || number < 1) {
      throw usageError(`issues[${index}].number must be a positive integer`, "Pass the GitHub issue number as a positive integer.")
    }
    const title = validateTitle(issue["title"], `issues[${index}].title`)
    const body = validateBody(issue["body"], `issues[${index}].body`)
    const existing = existingByNumber.get(number)
    if (existing !== undefined) {
      const skipped = cloneItem(existing)
      skippedExisting.push(skipped)
      if (isNeedsPlacement(skipped)) needsPlacement.push(cloneItem(skipped))
      continue
    }
    const created = createBacklogItem(
      dataDir,
      {
        title,
        body,
        placement: extractPlacementFromBody(body),
        status: "imported",
        source: { type: "gh-issue", number },
      },
      now,
    )
    existingByNumber.set(number, created)
    added.push(cloneItem(created))
    if (isNeedsPlacement(created)) needsPlacement.push(cloneItem(created))
  }
  return { added, skippedExisting, needsPlacement }
}

// Re-exported for callers that probe the markdown sidecar directly.
export function readBacklogMarkdown(dataDir: string, id: string): string | undefined {
  const validId = validateBacklogId(id)
  try {
    return readFileSync(backlogMdPath(dataDir, validId), "utf8")
  } catch {
    return undefined
  }
}
