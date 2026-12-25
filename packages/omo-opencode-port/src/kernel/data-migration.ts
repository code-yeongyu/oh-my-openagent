import { chmod, copyFile } from "node:fs/promises"
import { existsSync, lstatSync, mkdirSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from "node:fs"
import { dirname, join, resolve } from "node:path"
import { atomicWriteJson } from "./dori-helpers.ts"
import { resolvePortDataDir } from "./paths.ts"

/**
 * One-time copy migration of port-owned dataDir state from the legacy
 * <agentDir>/opencode-port tree to the new OpenCode data dir.
 * Allowlist: term/** and dori/** except dori/push/** (push gets a dual-read
 * in a later lane and must not be copied here). Source is never modified.
 * Fail-soft: every outcome is a structured result, this never throws.
 */

export interface PortDataMigrationDeps {
  /** Override used by tests to inject mid-copy failures. Default copies preserving mode. */
  copyFile?: (src: string, dst: string) => Promise<void> | void
  now?: () => number
  /** Lock age past which a held migration lock may be stolen. Default 120_000. */
  lockStaleMs?: number
}

export type PortDataMigrationStatus =
  | "migrated"
  | "already"
  | "skipped-lock"
  | "noop-same-dir"
  | "noop-no-legacy"
  | "failed"

export interface PortDataMigrationResult {
  status: PortDataMigrationStatus
  /** Files copied during this run. */
  files: number
  /** Sum of bytes copied during this run. */
  bytes: number
  /** Non-regular entries skipped during the walk (symlinks, sockets, fifos). */
  skippedSymlinks: number
  /** Destination files already identical (same size, mtime not older), not recopied. */
  skippedIdentical: number
  error?: string
}

export type MigratePortDataDirResult = PortDataMigrationResult

export interface MigratePortDataDirInput {
  legacyDir: string
  newDir: string
  deps?: PortDataMigrationDeps
}

export const PORT_DATA_MIGRATION_MARKER_FILENAME = ".migrated-from-omo-v1" as const
export const PORT_DATA_MIGRATION_LOCK_FILENAME = ".migrate.lock" as const
export const DEFAULT_PORT_DATA_MIGRATION_LOCK_STALE_MS = 120_000

/** Legacy default dataDir under any agent dir: <agentDir>/opencode-port. */
export function legacyPortDataDir(agentDir: string): string {
  return join(agentDir, "opencode-port")
}

export function portDataMigrationMarkerPath(newDir: string): string {
  return join(newDir, PORT_DATA_MIGRATION_MARKER_FILENAME)
}

export function portDataMigrationLockPath(newDir: string): string {
  return join(newDir, PORT_DATA_MIGRATION_LOCK_FILENAME)
}

interface ManifestEntry {
  src: string
  dst: string
  rel: string
  size: number
  mtimeMs: number
}

function errorMessage(err: unknown): string {
  return err instanceof Error ? err.message : String(err)
}

function errorCode(err: unknown): string | undefined {
  if (err !== null && typeof err === "object" && "code" in err) {
    const code = (err as { code?: unknown }).code
    return typeof code === "string" ? code : undefined
  }
  return undefined
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value)
}

async function defaultCopyFile(src: string, dst: string): Promise<void> {
  await copyFile(src, dst)
  const srcStat = statSync(src)
  await chmod(dst, srcStat.mode & 0o7777).catch(() => undefined)
  // Destination mtime stays at copy time: it is >= the source mtime the
  // identical-skip check compares against, unlike a Date-truncated rewrite.
}

function parseLockTs(raw: string): number | undefined {
  let parsed: unknown
  try {
    parsed = JSON.parse(raw)
  } catch {
    return undefined
  }
  if (!isRecord(parsed)) return undefined
  for (const field of ["ts", "acquiredAt", "at", "timestamp", "time"] as const) {
    const value = parsed[field]
    if (typeof value === "number" && Number.isFinite(value)) return value
    if (typeof value === "string" && value.trim() !== "") {
      const parsedTime = Date.parse(value)
      if (Number.isFinite(parsedTime)) return parsedTime
    }
  }
  return undefined
}

type LockAcquire = { acquired: true; ts: number } | { acquired: false }

/** Exclusive-create the migration lock; steal a stale holder exactly once. */
function acquireMigrationLock(lockPath: string, nowFn: () => number, staleMs: number): LockAcquire {
  const writeExclusive = (ts: number): void => {
    writeFileSync(lockPath, `${JSON.stringify({ pid: process.pid, ts })}\n`, {
      encoding: "utf8",
      mode: 0o600,
      flag: "wx",
    })
  }
  const ts = nowFn()
  try {
    writeExclusive(ts)
    return { acquired: true, ts }
  } catch (err) {
    if (errorCode(err) !== "EEXIST") throw err
  }
  let raw: string
  try {
    raw = readFileSync(lockPath, "utf8")
  } catch {
    return { acquired: false }
  }
  let existingTs = parseLockTs(raw)
  if (existingTs === undefined) {
    try {
      existingTs = lstatSync(lockPath).mtimeMs
    } catch {
      return { acquired: false }
    }
  }
  if (nowFn() - existingTs < staleMs) return { acquired: false }
  let reread: string
  try {
    reread = readFileSync(lockPath, "utf8")
  } catch {
    return { acquired: false }
  }
  if (reread !== raw) return { acquired: false }
  rmSync(lockPath, { force: true })
  const stealTs = nowFn()
  try {
    writeExclusive(stealTs)
    return { acquired: true, ts: stealTs }
  } catch (err) {
    if (errorCode(err) === "EEXIST") return { acquired: false }
    throw err
  }
}

function releaseMigrationLock(lockPath: string, ts: number): void {
  try {
    const parsed: unknown = JSON.parse(readFileSync(lockPath, "utf8"))
    if (isRecord(parsed) && parsed["pid"] === process.pid && parsed["ts"] === ts) {
      rmSync(lockPath, { force: true })
    }
  } catch {
    return
  }
}

function walkManifest(
  legacyDir: string,
  newDir: string,
): { entries: ManifestEntry[]; skippedSymlinks: number } {
  const entries: ManifestEntry[] = []
  let skippedSymlinks = 0

  const visit = (srcDir: string, dstDir: string, relPrefix: string, rootName: string): void => {
    const names = readdirSync(srcDir).sort()
    for (const name of names) {
      // Push state moves to the new dataDir in a later lane with its own
      // dual-read; the copy migration must never copy dori/push/**.
      if (rootName === "dori" && relPrefix === "" && name === "push") continue
      const src = join(srcDir, name)
      const dst = join(dstDir, name)
      const rel = relPrefix === "" ? name : `${relPrefix}/${name}`
      const stat = lstatSync(src)
      if (stat.isSymbolicLink()) {
        skippedSymlinks++
      } else if (stat.isDirectory()) {
        mkdirSync(dst, { recursive: true })
        visit(src, dst, rel, rootName)
      } else if (stat.isFile()) {
        entries.push({ src, dst, rel: `${rootName}/${rel}`, size: stat.size, mtimeMs: stat.mtimeMs })
      } else {
        skippedSymlinks++
      }
    }
  }

  for (const rootName of ["term", "dori"] as const) {
    const srcRoot = join(legacyDir, rootName)
    let rootStat
    try {
      rootStat = lstatSync(srcRoot)
    } catch (err) {
      if (errorCode(err) === "ENOENT") continue
      throw err
    }
    if (rootStat.isSymbolicLink() || !rootStat.isDirectory()) {
      skippedSymlinks++
      continue
    }
    const dstRoot = join(newDir, rootName)
    mkdirSync(dstRoot, { recursive: true })
    visit(srcRoot, dstRoot, "", rootName)
  }

  entries.sort((a, b) => (a.rel < b.rel ? -1 : a.rel > b.rel ? 1 : 0))
  return { entries, skippedSymlinks }
}

function destIsIdentical(entry: ManifestEntry): boolean {
  try {
    const dstStat = lstatSync(entry.dst)
    return dstStat.isFile() && dstStat.size === entry.size && dstStat.mtimeMs >= entry.mtimeMs
  } catch {
    return false
  }
}

function verifyManifest(entries: readonly ManifestEntry[]): string | undefined {
  for (const entry of entries) {
    let dstStat
    try {
      dstStat = statSync(entry.dst)
    } catch {
      return `verify failed: missing destination for ${entry.rel}`
    }
    if (!dstStat.isFile() || dstStat.size !== entry.size) {
      return `verify failed: size mismatch for ${entry.rel} (expected ${entry.size}, found ${dstStat.size})`
    }
  }
  return undefined
}

export async function migratePortDataDir(
  input: MigratePortDataDirInput,
): Promise<PortDataMigrationResult> {
  const deps = input.deps ?? {}
  const nowFn = deps.now ?? Date.now
  const staleMs =
    typeof deps.lockStaleMs === "number" && Number.isFinite(deps.lockStaleMs) && deps.lockStaleMs >= 0
      ? deps.lockStaleMs
      : DEFAULT_PORT_DATA_MIGRATION_LOCK_STALE_MS
  const copyFn = deps.copyFile ?? defaultCopyFile

  let files = 0
  let bytes = 0
  let skippedSymlinks = 0
  let skippedIdentical = 0
  let lockTs: number | undefined
  let lockPath: string | undefined

  const result = (status: PortDataMigrationStatus, error?: string): PortDataMigrationResult => ({
    status,
    files,
    bytes,
    skippedSymlinks,
    skippedIdentical,
    ...(error !== undefined ? { error } : {}),
  })

  try {
    const legacyDir = resolve(input.legacyDir)
    const newDir = resolve(input.newDir)
    if (legacyDir === newDir) return result("noop-same-dir")

    let legacyStat
    try {
      legacyStat = statSync(legacyDir)
    } catch (err) {
      if (errorCode(err) === "ENOENT") return result("noop-no-legacy")
      throw err
    }
    if (!legacyStat.isDirectory()) {
      return result("failed", `legacy port data dir is not a directory: ${input.legacyDir}`)
    }

    const markerPath = portDataMigrationMarkerPath(newDir)
    if (existsSync(markerPath)) return result("already")

    mkdirSync(newDir, { recursive: true })
    lockPath = portDataMigrationLockPath(newDir)
    const lock = acquireMigrationLock(lockPath, nowFn, staleMs)
    if (!lock.acquired) return result("skipped-lock")
    lockTs = lock.ts

    const manifest = walkManifest(legacyDir, newDir)
    skippedSymlinks = manifest.skippedSymlinks
    const entries = manifest.entries

    for (const entry of entries) {
      if (destIsIdentical(entry)) {
        skippedIdentical++
        continue
      }
      mkdirSync(dirname(entry.dst), { recursive: true })
      try {
        const dstStat = lstatSync(entry.dst)
        if (!dstStat.isFile()) {
          if (dstStat.isDirectory()) {
            throw new Error(`destination is a directory: ${entry.dst}`)
          }
          rmSync(entry.dst, { force: true })
        }
      } catch (err) {
        if (errorCode(err) !== "ENOENT") throw err
      }
      await copyFn(entry.src, entry.dst)
      files++
      bytes += entry.size
    }

    const verifyError = verifyManifest(entries)
    if (verifyError !== undefined) return result("failed", verifyError)

    const totalBytes = entries.reduce((sum, entry) => sum + entry.size, 0)
    // Marker written last, only after copy + verify: files/bytes are the
    // manifest totals (copied this run plus already-identical destinations).
    atomicWriteJson(
      markerPath,
      { from: input.legacyDir, to: input.newDir, at: nowFn(), files: entries.length, bytes: totalBytes },
      { mode: 0o600 },
    )
    return result("migrated")
  } catch (err) {
    return result("failed", errorMessage(err))
  } finally {
    if (lockPath !== undefined && lockTs !== undefined) {
      releaseMigrationLock(lockPath, lockTs)
    }
  }
}

export interface ResolveEffectivePortDataDirInput {
  agentDir: string
  env?: NodeJS.ProcessEnv
  home?: string
  explicitDataDir?: string
  migrateFn?: typeof migratePortDataDir
  log?: (msg: string) => void
}

export interface ResolveEffectivePortDataDirResult {
  dataDir: string
  migrated: boolean
  status: string
}

/**
 * Entry wiring for the dataDir move: resolve the desired dir, copy-migrate
 * the legacy tree into it when they differ, and fall back to the legacy dir
 * when migration cannot complete. Fail-soft: this never throws. An explicit
 * dataDir wins without migration; a desired dir equal to the legacy dir
 * (every agent-dir trio setup) is a noop and migrateFn is never called.
 * A noop-no-legacy result resolves to the desired dir: there is nothing to
 * copy and the new root is correct going forward.
 */
export async function resolveEffectivePortDataDir(
  input: ResolveEffectivePortDataDirInput,
): Promise<ResolveEffectivePortDataDirResult> {
  const safeLog = (msg: string): void => {
    try {
      input.log?.(msg)
    } catch {
      // A failing log sink must never break entry wiring.
    }
  }
  const desired = resolvePortDataDir({
    explicit: input.explicitDataDir,
    env: input.env,
    home: input.home,
    agentDir: input.agentDir,
  })
  const legacy = legacyPortDataDir(input.agentDir)
  if (input.explicitDataDir !== undefined && input.explicitDataDir !== "") {
    return { dataDir: input.explicitDataDir, migrated: false, status: "explicit" }
  }
  if (resolve(desired) === resolve(legacy)) {
    return { dataDir: desired, migrated: false, status: "noop-same-dir" }
  }
  const migrateFn = input.migrateFn ?? migratePortDataDir
  let result: PortDataMigrationResult
  try {
    result = await migrateFn({ legacyDir: legacy, newDir: desired })
  } catch (err) {
    safeLog(
      `port data migration failed: ${errorMessage(err)}; falling back to legacy dataDir ${legacy}`,
    )
    return { dataDir: legacy, migrated: false, status: "failed" }
  }
  switch (result.status) {
    case "migrated":
      return { dataDir: desired, migrated: true, status: "migrated" }
    case "already":
      return { dataDir: desired, migrated: false, status: "already" }
    case "failed":
    case "skipped-lock":
      safeLog(
        `port data migration ${result.status}${result.error !== undefined ? `: ${result.error}` : ""}; falling back to legacy dataDir ${legacy}`,
      )
      return { dataDir: legacy, migrated: false, status: result.status }
    case "noop-no-legacy":
      // Carve-out from the exists rule below: nothing to copy, and the
      // new root is correct going forward even though it does not exist yet.
      return { dataDir: desired, migrated: false, status: "noop-no-legacy" }
    case "noop-same-dir":
      return existsSync(desired)
        ? { dataDir: desired, migrated: false, status: "noop-same-dir" }
        : { dataDir: legacy, migrated: false, status: "noop-same-dir" }
    default:
      return existsSync(desired)
        ? { dataDir: desired, migrated: false, status: result.status }
        : { dataDir: legacy, migrated: false, status: result.status }
  }
}
