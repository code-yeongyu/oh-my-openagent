// Hermes-parity reimplementation (Nous Research Hermes Agent, MIT).
// Full-zip backup + restore + quick snapshots (S6-B01..B06, W10):
// a REAL zip archive writer/reader implemented here (local headers,
// central directory, EOCD; store + deflate via node:zlib; CRC32
// table; deterministic timestamps on request), sha256 manifest per
// file, atomic publish (staging sibling + rename), cross-process
// lock file, traversal refusal on restore (via the canonical
// archive-entry guard in hermes-sandbox-guards.ts), secret-file
// 0600 tightening, and keep-host import (host-owned gateway /
// messaging paths are skipped, never overwritten).
//
// Excluded live names and secret names mirror the Hermes census:
// excluded {.backup.lock, gateway.pid, cron.pid}; secrets
// {.env, auth.json, state.db, vault.key, vault.json.enc}.
// No timers, no network, no spawn.

import { createHash } from "node:crypto"
import {
  chmodSync,
  existsSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  renameSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs"
import { basename, dirname, join, relative } from "node:path"
import { deflateRawSync, inflateRawSync } from "node:zlib"
import { defineFeature, type FeatureContext, type MicroFeature } from "../kernel/micro-feature.ts"
import { normalizeHermesArchiveEntry } from "./hermes-sandbox-guards.ts"

export const HERMES_BACKUP_FORMAT = "omo-hermes-backup/1"
export const HERMES_BACKUP_MANIFEST_NAME = "hermes-backup-manifest.json"
export const HERMES_BACKUP_EXCLUDED_NAMES: ReadonlySet<string> = new Set([".backup.lock", "gateway.pid", "cron.pid"])
export const HERMES_BACKUP_SECRET_NAMES: ReadonlySet<string> = new Set([".env", "auth.json", "state.db", "vault.key", "vault.json.enc"])
/** Host-owned paths a keep-host import must never overwrite (S6-B06). */
export const HERMES_KEEP_HOST_PREFIXES: readonly string[] = ["gateway/", "messaging/", "channels/", "platforms/"]
export const HERMES_KEEP_HOST_FILES: readonly string[] = [".env", "auth.json"]
export const HERMES_QUICK_SNAPSHOTS_DIR = "state-snapshots"
/** Critical files a quick snapshot captures when present (S6-B02). */
export const HERMES_QUICK_SNAPSHOT_FILES: readonly string[] = ["config", ".env", "auth.json", "state.db", "cron"]

export class HermesBackupError extends Error {
  readonly code: string
  constructor(code: string, message: string) {
    super(message)
    this.code = code
  }
}

function sha256Hex(data: Buffer): string {
  return createHash("sha256").update(data).digest("hex")
}

function errText(err: unknown): string {
  return err instanceof Error ? err.message : String(err)
}

// ---------------------------------------------------------------------------
// CRC32 + ZIP writer (deterministic)
// ---------------------------------------------------------------------------

const CRC32_TABLE: Uint32Array = (() => {
  const table = new Uint32Array(256)
  for (let n = 0; n < 256; n += 1) {
    let c = n
    for (let k = 0; k < 8; k += 1) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1
    table[n] = c >>> 0
  }
  return table
})()

export function hermesCrc32(data: Buffer | Uint8Array): number {
  let crc = 0xffffffff
  for (const byte of data) {
    crc = (CRC32_TABLE[(crc ^ byte) & 0xff] ?? 0) ^ (crc >>> 8)
  }
  return (crc ^ 0xffffffff) >>> 0
}

function dosDateTime(ms: number): { date: number; time: number } {
  const d = new Date(ms)
  const year = Math.min(2107, Math.max(1980, d.getUTCFullYear()))
  const date = (((year - 1980) & 0x7f) << 9) | (((d.getUTCMonth() + 1) & 0xf) << 5) | (d.getUTCDate() & 0x1f)
  const time = (((d.getUTCHours() & 0x1f) << 11) | ((d.getUTCMinutes() & 0x3f) << 5) | (Math.floor(d.getUTCSeconds() / 2) & 0x1f))
  return { date: date & 0xffff, time: time & 0xffff }
}

export interface HermesZipEntryInput {
  name: string
  data: Buffer | Uint8Array
  /** 0 = store, 8 = deflate (default: deflate for non-empty, store for empty). */
  method?: 0 | 8
  /** Unix mode incl. file type, shifted into external attrs by the writer. Default regular 0644. */
  unixMode?: number
  mtimeMs?: number
}

const FIXED_EPOCH_MS = Date.UTC(1980, 0, 1, 0, 0, 0)

/** Builds a complete zip archive buffer (local headers + central directory + EOCD). */
export function buildHermesZipBuffer(entries: readonly HermesZipEntryInput[], opts: { deterministic?: boolean; nowMs?: number } = {}): Buffer {
  const fallbackMs = opts.deterministic === true ? FIXED_EPOCH_MS : (opts.nowMs ?? Date.now())
  const locals: Buffer[] = []
  const centrals: Buffer[] = []
  let offset = 0
  for (const entry of entries) {
    const nameBuf = Buffer.from(entry.name, "utf8")
    const data = Buffer.isBuffer(entry.data) ? entry.data : Buffer.from(entry.data)
    const method: 0 | 8 = entry.method ?? (data.length === 0 ? 0 : 8)
    const compressed = method === 8 ? deflateRawSync(data, { level: 6 }) : data
    const crc = hermesCrc32(data)
    const { date, time } = dosDateTime(entry.mtimeMs ?? fallbackMs)
    const versionNeeded = method === 8 ? 20 : 10

    const local = Buffer.alloc(30)
    local.writeUInt32LE(0x04034b50, 0)
    local.writeUInt16LE(versionNeeded, 4)
    local.writeUInt16LE(0x0800, 6) // UTF-8 filename flag
    local.writeUInt16LE(method, 8)
    local.writeUInt16LE(time, 10)
    local.writeUInt16LE(date, 12)
    local.writeUInt32LE(crc, 14)
    local.writeUInt32LE(compressed.length, 18)
    local.writeUInt32LE(data.length, 22)
    local.writeUInt16LE(nameBuf.length, 26)
    local.writeUInt16LE(0, 28)
    locals.push(local, nameBuf, compressed)

    const central = Buffer.alloc(46)
    const unixMode = entry.unixMode ?? 0o100644
    central.writeUInt32LE(0x02014b50, 0)
    central.writeUInt16LE(20, 4) // version made by (unix upper byte set below)
    central[5] = 3 // made by Unix
    central.writeUInt16LE(versionNeeded, 6)
    central.writeUInt16LE(0x0800, 8)
    central.writeUInt16LE(method, 10)
    central.writeUInt16LE(time, 12)
    central.writeUInt16LE(date, 14)
    central.writeUInt32LE(crc, 16)
    central.writeUInt32LE(compressed.length, 20)
    central.writeUInt32LE(data.length, 24)
    central.writeUInt16LE(nameBuf.length, 28)
    central.writeUInt32LE((unixMode << 16) >>> 0, 38)
    central.writeUInt32LE(offset, 42)
    centrals.push(central, nameBuf)

    offset += local.length + nameBuf.length + compressed.length
  }
  const centralSize = centrals.reduce((sum, b) => sum + b.length, 0)
  const eocd = Buffer.alloc(22)
  eocd.writeUInt32LE(0x06054b50, 0)
  eocd.writeUInt16LE(entries.length, 8)
  eocd.writeUInt16LE(entries.length, 10)
  eocd.writeUInt32LE(centralSize, 12)
  eocd.writeUInt32LE(offset, 16)
  return Buffer.concat([...locals, ...centrals, eocd])
}

// ---------------------------------------------------------------------------
// ZIP reader
// ---------------------------------------------------------------------------

export interface HermesZipEntry {
  name: string
  method: number
  crc32: number
  size: number
  compressedSize: number
  externalAttrs: number
  isSymlink: boolean
  data: Buffer
}

function findEocd(buf: Buffer): number {
  const min = Math.max(0, buf.length - 22 - 0xffff)
  for (let i = buf.length - 22; i >= min; i -= 1) {
    if (buf.readUInt32LE(i) === 0x06054b50) return i
  }
  throw new HermesBackupError("zip_eocd_not_found", "zip end-of-central-directory record not found; not a hermes backup archive")
}

/** Parses a zip buffer via its central directory; inflates deflate entries and verifies CRC32. */
export function readHermesZipBuffer(buf: Buffer): HermesZipEntry[] {
  const eocd = findEocd(buf)
  const count = buf.readUInt16LE(eocd + 10)
  const cdOffset = buf.readUInt32LE(eocd + 16)
  const entries: HermesZipEntry[] = []
  let p = cdOffset
  for (let i = 0; i < count; i += 1) {
    if (p + 46 > buf.length || buf.readUInt32LE(p) !== 0x02014b50) {
      throw new HermesBackupError("zip_central_corrupt", `zip central directory corrupt at entry ${i}`)
    }
    const method = buf.readUInt16LE(p + 10)
    const crc = buf.readUInt32LE(p + 16)
    const compressedSize = buf.readUInt32LE(p + 20)
    const size = buf.readUInt32LE(p + 24)
    const nameLen = buf.readUInt16LE(p + 28)
    const extraLen = buf.readUInt16LE(p + 30)
    const commentLen = buf.readUInt16LE(p + 32)
    const externalAttrs = buf.readUInt32LE(p + 38)
    const localOffset = buf.readUInt32LE(p + 42)
    const name = buf.subarray(p + 46, p + 46 + nameLen).toString("utf8")
    if (localOffset + 30 > buf.length || buf.readUInt32LE(localOffset) !== 0x04034b50) {
      throw new HermesBackupError("zip_local_corrupt", `zip local header corrupt for entry '${name}'`)
    }
    const localNameLen = buf.readUInt16LE(localOffset + 26)
    const localExtraLen = buf.readUInt16LE(localOffset + 28)
    const dataStart = localOffset + 30 + localNameLen + localExtraLen
    const compressed = buf.subarray(dataStart, dataStart + compressedSize)
    let data: Buffer
    if (method === 0) data = Buffer.from(compressed)
    else if (method === 8) data = inflateRawSync(compressed)
    else throw new HermesBackupError("zip_method_unsupported", `zip entry '${name}' uses unsupported method ${method}; refused`)
    if (data.length !== size) {
      throw new HermesBackupError("zip_size_mismatch", `zip entry '${name}' size mismatch (${data.length} != ${size})`)
    }
    if (hermesCrc32(data) !== crc) {
      throw new HermesBackupError("zip_crc_mismatch", `zip entry '${name}' CRC32 mismatch; archive corrupt`)
    }
    const unixMode = externalAttrs >>> 16
    entries.push({ name, method, crc32: crc, size, compressedSize, externalAttrs, isSymlink: (unixMode & 0o170000) === 0o120000, data })
    p += 46 + nameLen + extraLen + commentLen
  }
  return entries
}

// ---------------------------------------------------------------------------
// Backup creation (B01), atomic staging (B03)
// ---------------------------------------------------------------------------

export interface HermesBackupManifestFile {
  path: string
  sha256: string
  size: number
}

export interface HermesBackupManifest {
  format: string
  createdAtMs: number
  files: HermesBackupManifestFile[]
  errors: Array<{ path: string; error: string }>
  skippedSymlinks: string[]
}

export interface HermesBackupRoot {
  sourceDir: string
  /** Archive prefix for this root (default: root basename). */
  arcPrefix?: string
}

export type HermesBackupResult =
  | { ok: true; outPath: string; manifest: HermesBackupManifest; fileCount: number; totalBytes: number }
  | { ok: false; code: string; error: string; outPath?: string; manifest?: HermesBackupManifest }

function walkRootFiles(root: HermesBackupRoot, sink: { entries: HermesZipEntryInput[]; manifestFiles: HermesBackupManifestFile[]; errors: HermesBackupManifest["errors"]; skippedSymlinks: string[] }, deterministic: boolean, nowMs: number): void {
  const prefix = (root.arcPrefix ?? basename(root.sourceDir)).replace(/\/+$/, "")
  const visit = (dir: string): void => {
    let names: string[]
    try {
      names = readdirSync(dir)
    } catch (err) {
      sink.errors.push({ path: dir, error: errText(err) })
      return
    }
    names.sort()
    for (const name of names) {
      if (HERMES_BACKUP_EXCLUDED_NAMES.has(name)) continue
      const full = join(dir, name)
      const rel = relative(root.sourceDir, full)
      const arc = `${prefix}/${rel.replace(/\\/g, "/")}`
      let st
      try {
        st = statSync(full)
      } catch (err) {
        sink.errors.push({ path: arc, error: errText(err) })
        continue
      }
      if (st.isSymbolicLink()) {
        sink.skippedSymlinks.push(arc)
        continue
      }
      if (st.isDirectory()) {
        visit(full)
        continue
      }
      if (!st.isFile()) continue
      try {
        const data = readFileSync(full)
        sink.manifestFiles.push({ path: arc, sha256: sha256Hex(data), size: data.length })
        sink.entries.push({ name: arc, data, mtimeMs: deterministic ? FIXED_EPOCH_MS : st.mtimeMs })
      } catch (err) {
        sink.errors.push({ path: arc, error: errText(err) })
      }
    }
  }
  visit(root.sourceDir)
}

/**
 * Creates a full zip backup of the given roots. Refuses with
 * backup_in_progress when the lock file exists (cross-process
 * guard). Per-file read errors are kept as an incomplete archive
 * (still published, result ok:false code backup_incomplete),
 * mirroring upstream exit-1 semantics.
 */
export function createHermesBackup(input: {
  roots: readonly HermesBackupRoot[]
  outPath: string
  nowMs?: () => number
  deterministic?: boolean
}): HermesBackupResult {
  const nowMs = input.nowMs ?? Date.now
  const deterministic = input.deterministic === true
  const outDir = dirname(input.outPath)
  mkdirSync(outDir, { recursive: true })
  const lockPath = join(outDir, ".backup.lock")
  if (existsSync(lockPath)) {
    return { ok: false, code: "backup_in_progress", error: `backup refused: lock file '${lockPath}' exists (another backup in progress); exit 2 semantics` }
  }
  writeFileSync(lockPath, `${nowMs()}\n`, { flag: "wx" })
  try {
    const sink: { entries: HermesZipEntryInput[]; manifestFiles: HermesBackupManifestFile[]; errors: HermesBackupManifest["errors"]; skippedSymlinks: string[] } = {
      entries: [],
      manifestFiles: [],
      errors: [],
      skippedSymlinks: [],
    }
    for (const root of input.roots) walkRootFiles(root, sink, deterministic, nowMs())
    const manifest: HermesBackupManifest = {
      format: HERMES_BACKUP_FORMAT,
      createdAtMs: nowMs(),
      files: sink.manifestFiles,
      errors: sink.errors,
      skippedSymlinks: sink.skippedSymlinks,
    }
    const allEntries = [
      ...sink.entries,
      { name: HERMES_BACKUP_MANIFEST_NAME, data: Buffer.from(JSON.stringify(manifest, null, 2), "utf8"), mtimeMs: FIXED_EPOCH_MS },
    ]
    const zip = buildHermesZipBuffer(allEntries, { deterministic, nowMs: nowMs() })
    const stagingPath = join(outDir, `.staging-${basename(input.outPath)}`)
    writeFileSync(stagingPath, zip)
    renameSync(stagingPath, input.outPath)
    const totalBytes = sink.manifestFiles.reduce((sum, f) => sum + f.size, 0)
    if (sink.errors.length > 0) {
      return {
        ok: false,
        code: "backup_incomplete",
        error: `backup published incomplete: ${sink.errors.length} file(s) failed to read (see manifest errors)`,
        outPath: input.outPath,
        manifest,
      }
    }
    return { ok: true, outPath: input.outPath, manifest, fileCount: sink.manifestFiles.length, totalBytes }
  } catch (err) {
    if (err instanceof HermesBackupError) return { ok: false, code: err.code, error: err.message }
    return { ok: false, code: "backup_failed", error: errText(err) }
  } finally {
    try {
      rmSync(lockPath, { force: true })
    } catch {
      // Lock cleanup is best-effort; a stale lock refuses the next backup loudly.
    }
  }
}

/** Sweeps leftover atomic-staging siblings in a backup directory (B03). */
export function sweepHermesBackupStaging(dir: string): string[] {
  const removed: string[] = []
  let names: string[]
  try {
    names = readdirSync(dir)
  } catch {
    return removed
  }
  for (const name of names) {
    if (name.startsWith(".staging-")) {
      rmSync(join(dir, name), { recursive: true, force: true })
      removed.push(name)
    }
  }
  return removed
}

// ---------------------------------------------------------------------------
// Integrity verification (B04) + sqlite header probe
// ---------------------------------------------------------------------------

export function verifyHermesSqliteBuffer(data: Buffer): { ok: boolean; error?: string } {
  const magic = "SQLite format 3\0"
  if (data.length < 100) return { ok: false, error: `sqlite snapshot too small (${data.length} bytes < 100-byte header)` }
  if (data.subarray(0, magic.length).toString("latin1") !== magic) return { ok: false, error: "sqlite header magic mismatch" }
  return { ok: true }
}

export interface HermesBackupVerifyResult {
  ok: boolean
  code?: string
  error?: string
  files: Array<{ path: string; status: "ok" | "mismatch" | "missing" | "sqlite_bad" }>
  manifest?: HermesBackupManifest
}

/** Recomputes every manifest sha256 against the archive bytes; sqlite members get the header probe. */
export function verifyHermesBackup(zipPath: string): HermesBackupVerifyResult {
  let entries: HermesZipEntry[]
  try {
    entries = readHermesZipBuffer(readFileSync(zipPath))
  } catch (err) {
    if (err instanceof HermesBackupError) return { ok: false, code: err.code, error: err.message, files: [] }
    return { ok: false, code: "verify_failed", error: errText(err), files: [] }
  }
  const byName = new Map(entries.map((e) => [e.name, e]))
  const manifestEntry = byName.get(HERMES_BACKUP_MANIFEST_NAME)
  if (manifestEntry === undefined) {
    return { ok: false, code: "manifest_missing", error: `archive has no ${HERMES_BACKUP_MANIFEST_NAME}; refused`, files: [] }
  }
  let manifest: HermesBackupManifest
  try {
    manifest = JSON.parse(manifestEntry.data.toString("utf8")) as HermesBackupManifest
  } catch {
    return { ok: false, code: "manifest_corrupt", error: "backup manifest is not valid JSON; refused", files: [] }
  }
  const files: HermesBackupVerifyResult["files"] = []
  for (const file of manifest.files ?? []) {
    const entry = byName.get(file.path)
    if (entry === undefined) {
      files.push({ path: file.path, status: "missing" })
      continue
    }
    if (sha256Hex(entry.data) !== file.sha256 || entry.data.length !== file.size) {
      files.push({ path: file.path, status: "mismatch" })
      continue
    }
    if (file.path.endsWith("state.db")) {
      const sqlite = verifyHermesSqliteBuffer(entry.data)
      files.push({ path: file.path, status: sqlite.ok ? "ok" : "sqlite_bad" })
      continue
    }
    files.push({ path: file.path, status: "ok" })
  }
  const ok = files.every((f) => f.status === "ok")
  return { ok, files, manifest }
}

// ---------------------------------------------------------------------------
// Restore / import (B05) + keep-host (B06)
// ---------------------------------------------------------------------------

export interface HermesRestoreResult {
  ok: boolean
  code?: string
  error?: string
  restored: string[]
  skipped: Array<{ path: string; reason: string }>
  refused: string[]
}

function isKeepHostPath(path: string): boolean {
  const base = path.split("/").pop() ?? path
  if ((HERMES_KEEP_HOST_FILES as readonly string[]).includes(path)) return true
  if ((HERMES_KEEP_HOST_FILES as readonly string[]).includes(base)) return true
  return HERMES_KEEP_HOST_PREFIXES.some((prefix) => path.startsWith(prefix) || path.includes(`/${prefix}`))
}

/**
 * Restores a backup zip into destDir. ALL entries are validated
 * before anything is written: one traversal/absolute/control-char
 * entry refuses the whole restore and publishes nothing. Symlink
 * entries are skipped. With keepHost, host-owned paths (gateway /
 * messaging / channels / platforms trees and .env/auth.json) are
 * skipped so a backup never overwrites host-provisioned settings.
 * Secret files are tightened to 0600 after write.
 */
export function restoreHermesBackup(input: { zipPath: string; destDir: string; keepHost?: boolean; force?: boolean }): HermesRestoreResult {
  let entries: HermesZipEntry[]
  try {
    entries = readHermesZipBuffer(readFileSync(input.zipPath))
  } catch (err) {
    if (err instanceof HermesBackupError) return { ok: false, code: err.code, error: err.message, restored: [], skipped: [], refused: [] }
    return { ok: false, code: "restore_failed", error: errText(err), restored: [], skipped: [], refused: [] }
  }
  const refused: string[] = []
  const plan: Array<{ entry: HermesZipEntry; path: string }> = []
  for (const entry of entries) {
    if (entry.name === HERMES_BACKUP_MANIFEST_NAME) continue
    const normalized = normalizeHermesArchiveEntry(entry.name)
    if (!normalized.ok) {
      refused.push(entry.name)
      continue
    }
    plan.push({ entry, path: normalized.path })
  }
  if (refused.length > 0) {
    return {
      ok: false,
      code: "archive_traversal_refused",
      error: `restore refused: ${refused.length} archive entr${refused.length === 1 ? "y" : "ies"} failed traversal validation (${refused.join(", ")}); nothing was written`,
      restored: [],
      skipped: [],
      refused,
    }
  }
  const restored: string[] = []
  const skipped: HermesRestoreResult["skipped"] = []
  for (const { entry, path } of plan) {
    if (entry.isSymlink) {
      skipped.push({ path, reason: "symlink entry skipped" })
      continue
    }
    if (input.keepHost === true && isKeepHostPath(path)) {
      skipped.push({ path, reason: "keep-host: host-owned path preserved" })
      continue
    }
    const dest = join(input.destDir, ...path.split("/"))
    if (existsSync(dest) && input.force !== true) {
      skipped.push({ path, reason: "destination exists (pass force to overwrite)" })
      continue
    }
    mkdirSync(dirname(dest), { recursive: true })
    writeFileSync(dest, entry.data)
    const base = basename(path)
    if (HERMES_BACKUP_SECRET_NAMES.has(base)) {
      try {
        chmodSync(dest, 0o600)
      } catch {
        // Mode tightening is best-effort on filesystems without POSIX modes.
      }
    }
    restored.push(path)
  }
  return { ok: true, restored, skipped, refused: [] }
}

// ---------------------------------------------------------------------------
// Quick snapshots (B02)
// ---------------------------------------------------------------------------

export interface HermesQuickSnapshotInfo {
  id: string
  label?: string
  createdAtMs: number
  files: string[]
}

function quickSnapshotsRoot(dataDir: string): string {
  return join(dataDir, "backups", HERMES_QUICK_SNAPSHOTS_DIR)
}

function snapshotInfoFromDir(dir: string): HermesQuickSnapshotInfo | undefined {
  try {
    const raw = JSON.parse(readFileSync(join(dir, "snapshot.json"), "utf8")) as HermesQuickSnapshotInfo
    if (typeof raw.id !== "string" || raw.id === "") return undefined
    return { id: raw.id, label: raw.label, createdAtMs: typeof raw.createdAtMs === "number" ? raw.createdAtMs : 0, files: Array.isArray(raw.files) ? raw.files : [] }
  } catch {
    return undefined
  }
}

export function listHermesQuickSnapshots(dataDir: string): HermesQuickSnapshotInfo[] {
  const root = quickSnapshotsRoot(dataDir)
  let names: string[]
  try {
    names = readdirSync(root)
  } catch {
    return []
  }
  const infos: HermesQuickSnapshotInfo[] = []
  for (const name of names.sort()) {
    const info = snapshotInfoFromDir(join(root, name))
    if (info !== undefined) infos.push(info)
  }
  return infos.sort((a, b) => a.createdAtMs - b.createdAtMs)
}

/** Captures critical state files into a labeled quick snapshot; prunes oldest beyond keep. */
export function createHermesQuickSnapshot(input: {
  dataDir: string
  label?: string
  keep?: number
  nowMs?: () => number
  idFactory?: () => string
}): { ok: true; snapshot: HermesQuickSnapshotInfo; pruned: string[] } | { ok: false; code: string; error: string } {
  const now = input.nowMs ?? Date.now
  const createdAtMs = now()
  const id = input.idFactory !== undefined ? input.idFactory() : new Date(createdAtMs).toISOString().replace(/[:.]/g, "-")
  const root = quickSnapshotsRoot(input.dataDir)
  const dir = join(root, id)
  mkdirSync(dir, { recursive: true })
  const files: string[] = []
  const copyInto = (srcRel: string): void => {
    const src = join(input.dataDir, srcRel)
    if (!existsSync(src)) return
    const st = statSync(src)
    if (st.isDirectory()) {
      const walk = (d: string, relBase: string): void => {
        for (const name of readdirSync(d).sort()) {
          if (HERMES_BACKUP_EXCLUDED_NAMES.has(name)) continue
          const full = join(d, name)
          const rel = `${relBase}/${name}`
          const fst = statSync(full)
          if (fst.isDirectory()) {
            walk(full, rel)
          } else if (fst.isFile()) {
            const dest = join(dir, ...rel.split("/"))
            mkdirSync(dirname(dest), { recursive: true })
            writeFileSync(dest, readFileSync(full))
            files.push(rel)
          }
        }
      }
      walk(src, srcRel)
    } else if (st.isFile()) {
      const dest = join(dir, ...srcRel.split("/"))
      mkdirSync(dirname(dest), { recursive: true })
      writeFileSync(dest, readFileSync(src))
      files.push(srcRel)
    }
  }
  for (const rel of HERMES_QUICK_SNAPSHOT_FILES) copyInto(rel)
  const snapshot: HermesQuickSnapshotInfo = {
    id,
    ...(input.label !== undefined ? { label: input.label } : {}),
    createdAtMs,
    files: files.sort(),
  }
  writeFileSync(join(dir, "snapshot.json"), JSON.stringify(snapshot, null, 2))
  const pruned: string[] = []
  const keep = input.keep
  if (keep !== undefined && keep >= 0) {
    const all = listHermesQuickSnapshots(input.dataDir)
    while (all.length > keep) {
      const oldest = all.shift()
      if (oldest === undefined) break
      rmSync(join(root, oldest.id), { recursive: true, force: true })
      pruned.push(oldest.id)
    }
  }
  return { ok: true, snapshot, pruned }
}

/** Restores a quick snapshot's captured files into destDir (default: dataDir). */
export function restoreHermesQuickSnapshot(input: { dataDir: string; id: string; destDir?: string }): HermesRestoreResult {
  const dir = join(quickSnapshotsRoot(input.dataDir), input.id)
  const info = snapshotInfoFromDir(dir)
  if (info === undefined) {
    return { ok: false, code: "snapshot_not_found", error: `quick snapshot '${input.id}' not found; refused`, restored: [], skipped: [], refused: [] }
  }
  const destRoot = input.destDir ?? input.dataDir
  const restored: string[] = []
  const skipped: HermesRestoreResult["skipped"] = []
  const refused: string[] = []
  for (const rel of info.files) {
    const normalized = normalizeHermesArchiveEntry(rel)
    if (!normalized.ok) {
      refused.push(rel)
      continue
    }
    const src = join(dir, ...normalized.parts)
    if (!existsSync(src)) {
      skipped.push({ path: rel, reason: "snapshot file missing" })
      continue
    }
    const dest = join(destRoot, ...normalized.parts)
    mkdirSync(dirname(dest), { recursive: true })
    writeFileSync(dest, readFileSync(src))
    restored.push(normalized.path)
  }
  if (refused.length > 0) {
    return { ok: false, code: "archive_traversal_refused", error: `quick snapshot restore refused entries: ${refused.join(", ")}`, restored, skipped, refused }
  }
  return { ok: true, restored, skipped, refused: [] }
}

// ---------------------------------------------------------------------------
// MicroFeature
// ---------------------------------------------------------------------------

export interface HermesBackupService {
  createBackup: typeof createHermesBackup
  restoreBackup: typeof restoreHermesBackup
  verifyBackup: typeof verifyHermesBackup
  createQuickSnapshot: typeof createHermesQuickSnapshot
  listQuickSnapshots: typeof listHermesQuickSnapshots
  restoreQuickSnapshot: typeof restoreHermesQuickSnapshot
  sweepStaging: typeof sweepHermesBackupStaging
}

export function createHermesBackupFeature(): MicroFeature<Record<string, unknown>> {
  return defineFeature<Record<string, unknown>>({
    name: "hermes-backup",
    apiVersion: 1,
    provides: ["hermes-backup"],
    configSchema: {
      parse: (input: unknown) => (input !== null && typeof input === "object" && !Array.isArray(input) ? (input as Record<string, unknown>) : {}),
    },
    init(ctx: FeatureContext<Record<string, unknown>>) {
      const service: HermesBackupService = {
        createBackup: createHermesBackup,
        restoreBackup: restoreHermesBackup,
        verifyBackup: verifyHermesBackup,
        createQuickSnapshot: createHermesQuickSnapshot,
        listQuickSnapshots: listHermesQuickSnapshots,
        restoreQuickSnapshot: restoreHermesQuickSnapshot,
        sweepStaging: sweepHermesBackupStaging,
      }
      ctx.services.set("hermes-backup", service)
      ctx.log("hermes-backup ready", { dataDir: ctx.paths.dataDir })
      return {}
    },
  })
}
