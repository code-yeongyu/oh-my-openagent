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
import {
  appendJsonlFirstCloseWins,
  atomicWriteJson,
  DoriSdkError,
  readJsonSafe,
  readJsonlFirstCloseWins,
} from "../kernel/dori-helpers.ts"

// Pure file store for dori lanes (DORI-COMPAT-PLAN 2.2 dori-lanes state row,
// 2.4 lane-ledger and pane-inbox rows, 3.3 W2). No tools and no microlith
// registration live here; the dori-lanes feature lane consumes this module.
//
// The dataDir argument is the dori store root. Callers pass the canonical
// dataDir joined with "dori" so state lands at <dataDir>/dori/... in
// production, and a tmpdir directly in tests. Layout under the store root:
//   lanes/<key>.json                 lane record (atomic JSON)
//   lanes/<key>.reports.jsonl        append-only report journal
//   lanes/<key>.checkpoints.jsonl    write-once checkpoints, first close wins
//   briefs/<key>.md                  lane brief text
//   inbox/<ref>.jsonl                per-target inbox, queued/delivered/held
// Lane keys never contain "/", so the flat lanes/ layout cannot escape the
// store root. Inbox refs may contain ":", encoded as "%3A" in file names so
// refs stay valid file names on every platform. Timestamps are epoch ms.

export const LANE_STATUSES = [
  "working",
  "waiting",
  "ready",
  "done-claimed",
  "verified-done",
  "not-done",
  "closed",
  "lost",
  "migrating",
  "paused",
] as const

export type LaneStatus = (typeof LANE_STATUSES)[number]

export const LANE_PLACEMENTS = ["web", "app:vault", "app:bridge", "app:confirm", "none"] as const

export type LanePlacement = (typeof LANE_PLACEMENTS)[number]

export const STARTUP_VERDICTS = [
  "STARTUP_OK",
  "STARTUP_ERROR",
  "STARTUP_NO_GOAL",
  "STARTUP_DONE",
  "STARTUP_UNCONFIRMED",
] as const

export type StartupVerdict = (typeof STARTUP_VERDICTS)[number]

// Lane-key grammar: one or more lowercase slug segments joined by single
// "-" separators. The first segment starts with a lowercase letter; later
// segments are lowercase alphanumerics and may start with a digit. Total
// length is 2 to 41 characters, mirroring the upstream bounds
// (/^[a-z][a-z0-9-]{1,40}$/) while also refusing empty segments and a
// leading or trailing separator, which the upstream pattern allowed.
// "/" is not a separator: a slash would nest directories under lanes/ and
// break the flat file layout, so traversal forms fail this pattern too.
export const LANE_KEY_MIN_LENGTH = 2
export const LANE_KEY_MAX_LENGTH = 41
export const LANE_KEY_PATTERN = /^[a-z][a-z0-9]*(?:-[a-z0-9]+)*$/

export interface LaneRecord {
  key: string
  status: LaneStatus
  placement: string
  sessionID?: string
  taskID?: string
  briefPath?: string
  doneContract?: string
  startupVerdict?: string
  nudgeCount: number
  lastNudgeAt?: number
  lastReportAt?: number
  lastActivityAt: number
  createdAt: number
  updatedAt: number
}

export interface CreateLaneInput {
  key: string
  placement: string
  status?: LaneStatus
  sessionID?: string
  taskID?: string
  briefPath?: string
  doneContract?: string
  startupVerdict?: string
}

export interface UpdateLanePatch {
  status?: LaneStatus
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
}

export interface LaneStoreOptions {
  /** Epoch milliseconds used instead of Date.now() for stamps. */
  now?: number
}

export interface LaneListResult {
  lanes: LaneRecord[]
  corruptCount: number
}

export interface LaneReportEntry {
  text: string
  at?: number
  kind?: string
  status?: "working" | "waiting"
  evidence?: string[]
  from?: string
  laneKey?: string
  [field: string]: unknown
}

export interface LaneCheckpointEntry {
  stepId: string
  at?: number
  result?: string
  evidence?: string[]
  remoteEffect?: string
  laneKey?: string
  [field: string]: unknown
}

export interface AppendCheckpointResult {
  appended: boolean
  record: LaneCheckpointEntry
  /** The first record stored for this stepId, present only when appended is false. */
  existing?: LaneCheckpointEntry
}

export const INBOX_STATES = ["queued", "delivered", "held"] as const

export type InboxState = (typeof INBOX_STATES)[number]

export interface InboxEntry {
  id: string
  ref: string
  text: string
  state: InboxState
  at: number
  from?: string
  attempt?: number
  ackedAt?: number
  deliveredAt?: number
  [field: string]: unknown
}

export interface EnqueueInboxInput {
  text: string
  id?: string
  from?: string
  state?: InboxState
  at?: number
  attempt?: number
  [field: string]: unknown
}

export interface ListInboxOptions {
  state?: InboxState
}

const INBOX_REF_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._:@-]{0,127}$/

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value)
}

function usageError(message: string, hint: string): DoriSdkError {
  return new DoriSdkError("usage", message, { hint })
}

function requireDataDir(dataDir: string): string {
  if (typeof dataDir !== "string" || dataDir.trim() === "") {
    throw usageError("lane store requires a non-empty dataDir", "Pass the dori store root directory.")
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

function isLaneStatus(value: unknown): value is LaneStatus {
  return typeof value === "string" && (LANE_STATUSES as readonly string[]).includes(value)
}

function isInboxState(value: unknown): value is InboxState {
  return typeof value === "string" && (INBOX_STATES as readonly string[]).includes(value)
}

export function isValidLaneKey(key: unknown): key is string {
  return (
    typeof key === "string" &&
    key.length >= LANE_KEY_MIN_LENGTH &&
    key.length <= LANE_KEY_MAX_LENGTH &&
    LANE_KEY_PATTERN.test(key)
  )
}

export function validateLaneKey(key: unknown): string {
  if (typeof key !== "string" || key === "") {
    throw usageError("lane key must be a non-empty string", "Pass a lowercase slug lane key such as fix-login-2.")
  }
  if (key.length < LANE_KEY_MIN_LENGTH || key.length > LANE_KEY_MAX_LENGTH) {
    throw usageError(
      `lane key "${key}" has length ${key.length}, expected ${LANE_KEY_MIN_LENGTH} to ${LANE_KEY_MAX_LENGTH} characters`,
      "Shorten the lane key to at most 41 characters and at least 2.",
    )
  }
  if (!LANE_KEY_PATTERN.test(key)) {
    throw usageError(
      `invalid lane key "${key}"`,
      "Use lowercase slug segments joined by single - separators, starting with a letter; no uppercase, slash, underscore, dot, or empty segment.",
    )
  }
  return key
}

export function isValidInboxRef(ref: unknown): ref is string {
  return typeof ref === "string" && INBOX_REF_PATTERN.test(ref) && !ref.includes("..") && !ref.endsWith(".")
}

export function validateInboxRef(ref: unknown): string {
  if (!isValidInboxRef(ref)) {
    throw usageError(
      `invalid inbox ref "${String(ref)}"`,
      "Pass a ref of 1 to 128 characters from letters, digits, dot, underscore, colon, at-sign, or hyphen, with no traversal.",
    )
  }
  return ref
}

function lanesDir(dataDir: string): string {
  return join(requireDataDir(dataDir), "lanes")
}

export function laneFilePath(dataDir: string, key: string): string {
  return join(lanesDir(dataDir), `${validateLaneKey(key)}.json`)
}

export function briefFilePath(dataDir: string, key: string): string {
  return join(requireDataDir(dataDir), "briefs", `${validateLaneKey(key)}.md`)
}

export function laneReportsPath(dataDir: string, key: string): string {
  return join(lanesDir(dataDir), `${validateLaneKey(key)}.reports.jsonl`)
}

export function laneCheckpointsPath(dataDir: string, key: string): string {
  return join(lanesDir(dataDir), `${validateLaneKey(key)}.checkpoints.jsonl`)
}

export function inboxFilePath(dataDir: string, ref: string): string {
  const validRef = validateInboxRef(ref)
  return join(requireDataDir(dataDir), "inbox", `${validRef.replaceAll(":", "%3A")}.jsonl`)
}

function optionalString(value: unknown): string | undefined {
  return typeof value === "string" && value !== "" ? value : undefined
}

function finiteNumber(value: unknown, fallback: number): number {
  return typeof value === "number" && Number.isFinite(value) && value >= 0 ? value : fallback
}

function parseLaneRecord(raw: unknown, expectedKey: string): LaneRecord | undefined {
  if (!isRecord(raw)) return undefined
  if (raw["key"] !== expectedKey) return undefined
  if (!isLaneStatus(raw["status"])) return undefined
  const placement = optionalString(raw["placement"])
  if (placement === undefined) return undefined
  const createdAt = finiteNumber(raw["createdAt"], 0)
  const record: LaneRecord = {
    key: expectedKey,
    status: raw["status"],
    placement,
    nudgeCount: Math.trunc(finiteNumber(raw["nudgeCount"], 0)),
    lastActivityAt: finiteNumber(raw["lastActivityAt"], createdAt),
    createdAt,
    updatedAt: finiteNumber(raw["updatedAt"], createdAt),
  }
  const sessionID = optionalString(raw["sessionID"])
  if (sessionID !== undefined) record.sessionID = sessionID
  const taskID = optionalString(raw["taskID"])
  if (taskID !== undefined) record.taskID = taskID
  const briefPath = optionalString(raw["briefPath"])
  if (briefPath !== undefined) record.briefPath = briefPath
  const doneContract = optionalString(raw["doneContract"])
  if (doneContract !== undefined) record.doneContract = doneContract
  const startupVerdict = optionalString(raw["startupVerdict"])
  if (startupVerdict !== undefined) record.startupVerdict = startupVerdict
  if (typeof raw["lastNudgeAt"] === "number" && Number.isFinite(raw["lastNudgeAt"])) record.lastNudgeAt = raw["lastNudgeAt"]
  if (typeof raw["lastReportAt"] === "number" && Number.isFinite(raw["lastReportAt"])) record.lastReportAt = raw["lastReportAt"]
  return record
}

function requireLane(dataDir: string, key: string): LaneRecord {
  const validKey = validateLaneKey(key)
  const lane = getLane(dataDir, validKey)
  if (lane === undefined) {
    throw new DoriSdkError("not_found", `lane not found: ${validKey}`, {
      code: "lane_not_found",
      hint: "Create the lane first, or check the lane key.",
    })
  }
  return lane
}

function requiredOptionalString(value: unknown, field: string): string | undefined {
  if (value === undefined) return undefined
  if (typeof value !== "string" || value.trim() === "") {
    throw usageError(`${field} must be a non-empty string when given`, `Pass ${field} as a non-empty string or omit it.`)
  }
  return value
}

export function createLane(dataDir: string, input: CreateLaneInput, options?: LaneStoreOptions): LaneRecord {
  requireDataDir(dataDir)
  if (!isRecord(input)) {
    throw usageError("createLane requires an input object", "Pass { key, placement } as the lane input.")
  }
  const key = validateLaneKey(input["key"])
  if (typeof input["placement"] !== "string" || input["placement"].trim() === "") {
    throw usageError("lane placement must be a non-empty string", "Pass a placement value such as web or none.")
  }
  if (input["status"] !== undefined && !isLaneStatus(input["status"])) {
    throw usageError(`invalid lane status "${String(input["status"])}"`, `Pass one of: ${LANE_STATUSES.join(", ")}.`)
  }
  const now = resolveNow(options?.now, "now")
  const record: LaneRecord = {
    key,
    status: input["status"] ?? "working",
    placement: input["placement"].trim(),
    nudgeCount: 0,
    lastActivityAt: now,
    createdAt: now,
    updatedAt: now,
  }
  const sessionID = requiredOptionalString(input["sessionID"], "sessionID")
  if (sessionID !== undefined) record.sessionID = sessionID
  const taskID = requiredOptionalString(input["taskID"], "taskID")
  if (taskID !== undefined) record.taskID = taskID
  const briefPath = requiredOptionalString(input["briefPath"], "briefPath")
  if (briefPath !== undefined) record.briefPath = briefPath
  const doneContract = requiredOptionalString(input["doneContract"], "doneContract")
  if (doneContract !== undefined) record.doneContract = doneContract
  const startupVerdict = requiredOptionalString(input["startupVerdict"], "startupVerdict")
  if (startupVerdict !== undefined) record.startupVerdict = startupVerdict

  const path = laneFilePath(dataDir, key)
  if (existsSync(path)) {
    throw new DoriSdkError("wrong_state", `lane already exists: ${key}`, {
      code: "lane_exists",
      hint: "Choose a different lane key, or read the existing lane with getLane.",
      details: { key },
    })
  }
  atomicWriteJson(path, record)
  return { ...record }
}

export function getLane(dataDir: string, key: string): LaneRecord | undefined {
  const validKey = validateLaneKey(key)
  const raw = readJsonSafe<unknown>(laneFilePath(dataDir, validKey))
  if (raw === undefined) return undefined
  return parseLaneRecord(raw, validKey)
}

export function listLanes(dataDir: string): LaneListResult {
  const dir = lanesDir(dataDir)
  let names: string[]
  try {
    names = readdirSync(dir)
  } catch {
    return { lanes: [], corruptCount: 0 }
  }
  const lanes: LaneRecord[] = []
  let corruptCount = 0
  for (const name of names.filter((entry) => entry.endsWith(".json")).sort()) {
    const key = name.slice(0, -".json".length)
    if (!isValidLaneKey(key)) {
      corruptCount += 1
      continue
    }
    const lane = getLane(dataDir, key)
    if (lane === undefined) {
      corruptCount += 1
      continue
    }
    lanes.push(lane)
  }
  lanes.sort((a, b) => (a.key < b.key ? -1 : a.key > b.key ? 1 : 0))
  return { lanes, corruptCount }
}

function applyStringPatch(record: LaneRecord, field: "sessionID" | "taskID" | "briefPath" | "doneContract" | "startupVerdict", value: string | undefined): void {
  if (value === undefined) return
  if (value === "") {
    delete record[field]
    return
  }
  if (typeof value !== "string") {
    throw usageError(`${field} must be a string`, `Pass ${field} as a string, or an empty string to clear it.`)
  }
  record[field] = value
}

function applyNumberPatch(record: LaneRecord, field: "lastNudgeAt" | "lastReportAt" | "lastActivityAt", value: number | undefined): void {
  if (value === undefined) return
  if (typeof value !== "number" || !Number.isFinite(value) || value < 0) {
    throw usageError(`${field} must be a finite epoch-millisecond number >= 0`, `Pass ${field} as epoch milliseconds.`)
  }
  record[field] = value
}

export function updateLane(dataDir: string, key: string, patch: UpdateLanePatch, options?: LaneStoreOptions): LaneRecord {
  requireDataDir(dataDir)
  if (patch === null || typeof patch !== "object" || Array.isArray(patch)) {
    throw usageError("updateLane requires a patch object", "Pass the lane fields to change.")
  }
  const current = requireLane(dataDir, key)
  const record: LaneRecord = { ...current }
  if (patch["status"] !== undefined) {
    if (!isLaneStatus(patch["status"])) {
      throw usageError(`invalid lane status "${String(patch["status"])}"`, `Pass one of: ${LANE_STATUSES.join(", ")}.`)
    }
    record.status = patch["status"]
  }
  if (patch["placement"] !== undefined) {
    if (typeof patch["placement"] !== "string" || patch["placement"].trim() === "") {
      throw usageError("lane placement must be a non-empty string", "Pass a placement value such as web or none.")
    }
    record.placement = patch["placement"].trim()
  }
  applyStringPatch(record, "sessionID", patch.sessionID)
  applyStringPatch(record, "taskID", patch.taskID)
  applyStringPatch(record, "briefPath", patch.briefPath)
  applyStringPatch(record, "doneContract", patch.doneContract)
  applyStringPatch(record, "startupVerdict", patch.startupVerdict)
  if (patch["nudgeCount"] !== undefined) {
    const count = patch["nudgeCount"]
    if (typeof count !== "number" || !Number.isFinite(count) || count < 0) {
      throw usageError("nudgeCount must be a finite number >= 0", "Pass nudgeCount as a non-negative number.")
    }
    record.nudgeCount = Math.trunc(count)
  }
  applyNumberPatch(record, "lastNudgeAt", patch.lastNudgeAt)
  applyNumberPatch(record, "lastReportAt", patch.lastReportAt)
  applyNumberPatch(record, "lastActivityAt", patch.lastActivityAt)
  record.updatedAt = resolveNow(options?.now, "now")
  atomicWriteJson(laneFilePath(dataDir, record.key), record)
  return { ...record }
}

export function updateLaneStatus(dataDir: string, key: string, status: LaneStatus, options?: LaneStoreOptions): LaneRecord {
  if (!isLaneStatus(status)) {
    throw usageError(`invalid lane status "${String(status)}"`, `Pass one of: ${LANE_STATUSES.join(", ")}.`)
  }
  return updateLane(dataDir, key, { status }, options)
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

export function writeBrief(dataDir: string, key: string, content: string): string {
  if (typeof content !== "string") {
    throw usageError("brief content must be a string", "Pass the brief markdown text.")
  }
  const path = briefFilePath(dataDir, key)
  atomicWriteText(path, content)
  if (getLane(dataDir, key) !== undefined) {
    updateLane(dataDir, key, { briefPath: path })
  }
  return path
}

export function readBrief(dataDir: string, key: string): string | undefined {
  const path = briefFilePath(dataDir, key)
  try {
    return readFileSync(path, "utf8")
  } catch {
    return undefined
  }
}

function validateEvidence(value: unknown, field: string): string[] | undefined {
  if (value === undefined) return undefined
  if (!Array.isArray(value) || value.some((entry) => typeof entry !== "string")) {
    throw usageError(`${field} must be an array of strings`, `Pass ${field} as a list of evidence strings.`)
  }
  return [...value]
}

function isReportEntry(value: unknown): value is LaneReportEntry {
  return isRecord(value) && typeof value["text"] === "string"
}

function isCheckpointEntry(value: unknown): value is LaneCheckpointEntry {
  return isRecord(value) && typeof value["stepId"] === "string"
}

export function appendReport(dataDir: string, key: string, entry: LaneReportEntry, options?: LaneStoreOptions): LaneReportEntry {
  requireDataDir(dataDir)
  if (!isRecord(entry)) {
    throw usageError("report entry must be an object", "Pass a report entry with non-empty text.")
  }
  const lane = requireLane(dataDir, key)
  if (typeof entry["text"] !== "string" || entry["text"].trim() === "") {
    throw usageError("report text must be a non-empty string", "Pass the report text the lane is reporting.")
  }
  if (entry["kind"] !== undefined && typeof entry["kind"] !== "string") {
    throw usageError("report kind must be a string", "Pass a report kind such as milestone or blocker, or omit it.")
  }
  if (entry["from"] !== undefined && typeof entry["from"] !== "string") {
    throw usageError("report from must be a string", "Pass the report sender, or omit it.")
  }
  if (entry["status"] !== undefined && entry["status"] !== "working" && entry["status"] !== "waiting") {
    throw usageError(`invalid report status "${String(entry["status"])}"`, "Pass a report status of working or waiting, or omit it.")
  }
  const evidence = validateEvidence(entry["evidence"], "evidence")
  const at = entry["at"] !== undefined ? resolveNow(entry["at"], "at") : resolveNow(options?.now, "now")
  const stored: LaneReportEntry = { ...entry, laneKey: lane.key, at }
  if (evidence !== undefined) stored["evidence"] = evidence
  appendJsonlFirstCloseWins(laneReportsPath(dataDir, lane.key), stored)
  const updated: LaneRecord = {
    ...lane,
    nudgeCount: 0,
    lastReportAt: at,
    lastActivityAt: at,
    updatedAt: at,
    ...(stored["status"] !== undefined ? { status: stored["status"] } : {}),
  }
  delete updated.lastNudgeAt
  atomicWriteJson(laneFilePath(dataDir, lane.key), updated)
  return evidence !== undefined ? { ...stored, evidence } : { ...stored }
}

export function readReports(dataDir: string, key: string): LaneReportEntry[] {
  const path = laneReportsPath(dataDir, key)
  return readJsonlFirstCloseWins<unknown>(path).filter(isReportEntry)
}

export function appendCheckpoint(dataDir: string, key: string, entry: LaneCheckpointEntry, options?: LaneStoreOptions): AppendCheckpointResult {
  requireDataDir(dataDir)
  if (!isRecord(entry)) {
    throw usageError("checkpoint entry must be an object", "Pass a checkpoint entry with a stepId.")
  }
  const lane = requireLane(dataDir, key)
  if (typeof entry["stepId"] !== "string" || entry["stepId"].trim() === "") {
    throw usageError("checkpoint stepId must be a non-empty string", "Pass the completed step id to record once.")
  }
  const stepId = entry["stepId"].trim()
  if (stepId.length > 128 || stepId.includes("\0")) {
    throw usageError("checkpoint stepId must be at most 128 characters", "Shorten the checkpoint step id.")
  }
  if (entry["result"] !== undefined && typeof entry["result"] !== "string") {
    throw usageError("checkpoint result must be a string", "Pass the checkpoint result text, or omit it.")
  }
  if (entry["remoteEffect"] !== undefined && typeof entry["remoteEffect"] !== "string") {
    throw usageError("checkpoint remoteEffect must be a string", "Pass the remote effect receipt, or omit it.")
  }
  const evidence = validateEvidence(entry["evidence"], "evidence")
  const at = entry["at"] !== undefined ? resolveNow(entry["at"], "at") : resolveNow(options?.now, "now")
  const stored: LaneCheckpointEntry = { ...entry, laneKey: lane.key, stepId, at }
  if (evidence !== undefined) stored["evidence"] = evidence
  const result = appendJsonlFirstCloseWins(laneCheckpointsPath(dataDir, lane.key), stored, "stepId")
  if (!result.appended && result.existing !== undefined) {
    return { appended: false, record: stored, existing: result.existing }
  }
  return { appended: result.appended, record: result.record }
}

export function readCheckpoints(dataDir: string, key: string): LaneCheckpointEntry[] {
  const path = laneCheckpointsPath(dataDir, key)
  return readJsonlFirstCloseWins<unknown>(path, "stepId").filter(isCheckpointEntry)
}

function normalizeInboxEntry(record: Record<string, unknown>, fallbackRef: string): InboxEntry | undefined {
  const id = record["id"]
  const text = record["text"]
  if (typeof id !== "string" || id === "" || typeof text !== "string") return undefined
  const state = isInboxState(record["state"]) ? record["state"] : "queued"
  const entry: InboxEntry = { ...record, id, ref: optionalString(record["ref"]) ?? fallbackRef, text, state, at: finiteNumber(record["at"], 0) }
  delete entry["kind"]
  entry["ref"] = optionalString(record["ref"]) ?? fallbackRef
  if (entry["from"] !== undefined && typeof entry["from"] !== "string") delete entry["from"]
  if (entry["attempt"] !== undefined && (typeof entry["attempt"] !== "number" || !Number.isFinite(entry["attempt"]))) delete entry["attempt"]
  if (entry["ackedAt"] !== undefined && (typeof entry["ackedAt"] !== "number" || !Number.isFinite(entry["ackedAt"]))) delete entry["ackedAt"]
  if (entry["deliveredAt"] !== undefined && (typeof entry["deliveredAt"] !== "number" || !Number.isFinite(entry["deliveredAt"]))) delete entry["deliveredAt"]
  return entry
}

function mergeInboxRecords(records: readonly unknown[], fallbackRef: string): InboxEntry[] {
  const byId = new Map<string, InboxEntry>()
  for (const record of records) {
    if (!isRecord(record)) continue
    if (record["kind"] === "ack") {
      const id = record["id"]
      if (typeof id !== "string") continue
      const existing = byId.get(id)
      if (existing === undefined) continue
      const ackAt = finiteNumber(record["ackedAt"] ?? record["at"], existing.at)
      existing.state = "delivered"
      existing.ackedAt = ackAt
      existing.deliveredAt = ackAt
      continue
    }
    const entry = normalizeInboxEntry(record, fallbackRef)
    if (entry === undefined) continue
    if (!byId.has(entry.id)) byId.set(entry.id, entry)
  }
  return [...byId.values()]
}

function readInboxFile(path: string, ref: string): InboxEntry[] {
  return mergeInboxRecords(readJsonlFirstCloseWins<unknown>(path), ref)
}

export function enqueueInbox(dataDir: string, ref: string, entry: EnqueueInboxInput, options?: LaneStoreOptions): InboxEntry {
  requireDataDir(dataDir)
  const validRef = validateInboxRef(ref)
  if (!isRecord(entry)) {
    throw usageError("inbox entry must be an object", "Pass an inbox entry with non-empty text.")
  }
  if (typeof entry["text"] !== "string" || entry["text"].trim() === "") {
    throw usageError("inbox text must be a non-empty string", "Pass the message text to queue.")
  }
  if (entry["from"] !== undefined && typeof entry["from"] !== "string") {
    throw usageError("inbox from must be a string", "Pass the message sender, or omit it.")
  }
  if (entry["state"] !== undefined && !isInboxState(entry["state"])) {
    throw usageError(`invalid inbox state "${String(entry["state"])}"`, `Pass one of: ${INBOX_STATES.join(", ")}.`)
  }
  let id: string
  if (entry["id"] === undefined) {
    id = randomUUID()
  } else {
    if (typeof entry["id"] !== "string" || entry["id"].trim() === "" || entry["id"].trim().length > 128 || entry["id"].includes("\0")) {
      throw usageError("inbox id must be a non-empty string of at most 128 characters", "Pass a short inbox entry id, or omit it to generate one.")
    }
    id = entry["id"].trim()
  }
  if (entry["attempt"] !== undefined && (typeof entry["attempt"] !== "number" || !Number.isFinite(entry["attempt"]) || entry["attempt"] < 0)) {
    throw usageError("inbox attempt must be a finite number >= 0", "Pass attempt as a non-negative number, or omit it.")
  }
  const at = entry["at"] !== undefined ? resolveNow(entry["at"], "at") : resolveNow(options?.now, "now")
  const stored: InboxEntry = {
    ...entry,
    id,
    ref: validRef,
    text: entry["text"],
    state: entry["state"] ?? "queued",
    at,
  }
  if (entry["attempt"] !== undefined) stored["attempt"] = Math.trunc(entry["attempt"])
  const path = inboxFilePath(dataDir, validRef)
  const result = appendJsonlFirstCloseWins(path, stored, "id")
  if (!result.appended && result.existing !== undefined) {
    return normalizeInboxEntry(result.existing, validRef) ?? { ...stored }
  }
  return normalizeInboxEntry(result.record, validRef) ?? { ...stored }
}

export function listInbox(dataDir: string, ref?: string, options?: ListInboxOptions): InboxEntry[] {
  requireDataDir(dataDir)
  if (options?.state !== undefined && !isInboxState(options.state)) {
    throw usageError(`invalid inbox state filter "${String(options.state)}"`, `Pass one of: ${INBOX_STATES.join(", ")}.`)
  }
  const stateFilter = options?.state
  let entries: InboxEntry[]
  if (ref !== undefined) {
    const validRef = validateInboxRef(ref)
    entries = readInboxFile(inboxFilePath(dataDir, validRef), validRef)
  } else {
    const dir = join(requireDataDir(dataDir), "inbox")
    let names: string[]
    try {
      names = readdirSync(dir)
    } catch {
      return []
    }
    entries = []
    for (const name of names.filter((entry) => entry.endsWith(".jsonl")).sort()) {
      const fallbackRef = name.slice(0, -".jsonl".length).replaceAll("%3A", ":")
      entries.push(...readInboxFile(join(dir, name), fallbackRef))
    }
  }
  return stateFilter === undefined ? entries : entries.filter((entry) => entry.state === stateFilter)
}

export function ackInbox(dataDir: string, ref: string, id: string, options?: LaneStoreOptions): InboxEntry {
  requireDataDir(dataDir)
  const validRef = validateInboxRef(ref)
  if (typeof id !== "string" || id.trim() === "") {
    throw usageError("inbox id must be a non-empty string", "Pass the inbox entry id to acknowledge.")
  }
  const ackId = id.trim()
  const path = inboxFilePath(dataDir, validRef)
  const found = readInboxFile(path, validRef).find((entry) => entry.id === ackId)
  if (found === undefined) {
    throw new DoriSdkError("not_found", `inbox entry not found: ${validRef}/${ackId}`, {
      code: "inbox_entry_not_found",
      hint: "List the inbox for this ref and pass an existing entry id.",
    })
  }
  if (found.state === "delivered" && found.ackedAt !== undefined) return { ...found }
  const now = resolveNow(options?.now, "now")
  const marker = { id: ackId, ref: validRef, kind: "ack", state: "delivered" as const, at: now, ackedAt: now }
  appendJsonlFirstCloseWins(path, marker)
  return { ...found, state: "delivered", ackedAt: now, deliveredAt: now }
}
