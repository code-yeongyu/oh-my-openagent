import {
  existsSync,
  lstatSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  realpathSync,
  renameSync,
  rmdirSync,
  rmSync,
  unlinkSync,
  writeFileSync,
} from "node:fs"
import { basename, dirname, join, resolve } from "node:path"

import { log } from "./logger"
import { ACCEPTED_PACKAGE_NAMES } from "./plugin-identity"

/**
 * OpenCode installs every npm plugin into a sandbox of its own at
 * `<opencode cache>/packages/<plugin spec>/node_modules/<package>`, and its
 * `Npm.add()` returns that copy as soon as `node_modules/<package>` exists --
 * it never re-resolves the tag. A moving tag (`@latest`, `@beta`, or a bare
 * name, which OpenCode expands to `<name>@latest`) therefore stays frozen at
 * whatever version was installed first until the sandbox is replaced or gone.
 *
 * These helpers own that path layout -- where a spec's sandbox lives, whether
 * a directory really is one of our sandboxes (either the active spec entry or
 * a hidden versioned/retired sibling directory), and per-process leases -- so
 * the update checker, doctor, and installer act under the same guard.
 */

const SANDBOX_PARENT_DIR = "packages"
const REFRESH_MARKER_FILE = ".omo-refresh-pending"
const LEASE_DIR = ".omo-leases"
const VERSIONED_SANDBOX_RE = /^\.(.+)\.(gen|retired)-.+$/

export interface ParsedVersionedSandboxName {
  readonly spec: string
  readonly kind: "gen" | "retired"
}

export function getPluginSandboxRoot(cacheDir: string): string {
  return join(cacheDir, SANDBOX_PARENT_DIR)
}

/**
 * The spec OpenCode installs for a config plugin entry. A bare package name
 * becomes `<name>@latest`, mirroring OpenCode's own plugin-target resolution.
 * Returns null for entries that are not this plugin (`file:` dev entries and
 * third-party plugins).
 */
export function toPluginSandboxSpec(entry: string): string | null {
  const name = ACCEPTED_PACKAGE_NAMES.find((candidate) => entry === candidate || entry.startsWith(`${candidate}@`))
  if (!name) return null
  return entry === name ? `${name}@latest` : entry
}

export function getPluginSandboxDir(cacheDir: string, entry: string): string | null {
  const spec = toPluginSandboxSpec(entry)
  if (!spec) return null
  return join(getPluginSandboxRoot(cacheDir), spec)
}

export function parseVersionedPluginSandboxName(dirName: string): ParsedVersionedSandboxName | null {
  const match = VERSIONED_SANDBOX_RE.exec(dirName)
  if (!match) return null
  const [, rawSpec, kind] = match
  if (!rawSpec || (kind !== "gen" && kind !== "retired")) return null
  if (toPluginSandboxSpec(rawSpec) === null) return null
  return { spec: rawSpec, kind }
}

export function canonicalizeSandboxPath(path: string): string {
  try {
    return realpathSync(path)
  } catch {
    return resolve(path)
  }
}

export function getPluginSandboxSpecForDir(dir: string, cacheDir: string): string | null {
  if (canonicalizeSandboxPath(dirname(dir)) !== canonicalizeSandboxPath(getPluginSandboxRoot(cacheDir))) {
    return null
  }
  const name = basename(dir)
  if (toPluginSandboxSpec(name) !== null) return name
  return parseVersionedPluginSandboxName(name)?.spec ?? null
}

export function getActivePluginSandboxEntryDir(dir: string, cacheDir: string): string | null {
  const spec = getPluginSandboxSpecForDir(dir, cacheDir)
  if (!spec) return null
  return join(getPluginSandboxRoot(cacheDir), spec)
}

/**
 * Guards every removal and mutation: true only for a direct child of
 * `<cacheDir>/packages` named after one of this plugin's package specs, or a
 * hidden versioned/retired sibling directory belonging to one of those specs.
 */
export function isPluginSandboxDir(dir: string, cacheDir: string): boolean {
  return getPluginSandboxSpecForDir(dir, cacheDir) !== null
}

export function isOpenCodeManagedSandboxPath(dir: string): boolean {
  if (basename(dirname(dir)) !== SANDBOX_PARENT_DIR) return false
  const name = basename(dir)
  return toPluginSandboxSpec(name) !== null || parseVersionedPluginSandboxName(name) !== null
}

export function isPluginSandboxSymlink(dir: string): boolean {
  try {
    return lstatSync(dir).isSymbolicLink()
  } catch {
    return false
  }
}

function pathEntryExists(path: string): boolean {
  try {
    lstatSync(path)
    return true
  } catch {
    return false
  }
}

export function unlinkSymlinkOrJunction(linkPath: string): void {
  try {
    unlinkSync(linkPath)
  } catch (error) {
    if (process.platform === "win32") {
      rmdirSync(linkPath)
      return
    }
    throw error
  }
}

export function readPluginSandboxVersion(sandboxDir: string): string | null {
  for (const name of ACCEPTED_PACKAGE_NAMES) {
    const pkgPath = join(sandboxDir, "node_modules", name, "package.json")
    if (!existsSync(pkgPath)) continue
    try {
      const parsed = JSON.parse(readFileSync(pkgPath, "utf-8")) as { version?: unknown }
      if (typeof parsed.version === "string" && parsed.version.length > 0) {
        return parsed.version
      }
    } catch {
      continue
    }
  }
  return null
}

/**
 * Removes the whole sandbox directory (or only the symlink entry when the
 * sandbox is backed by a versioned generation directory).
 *
 * A real directory is renamed aside before it is deleted so a partial failure
 * (EBUSY/EPERM on Windows, EACCES) never leaves a half-deleted copy that
 * OpenCode would load on next start.
 */
export function removePluginSandbox(dir: string, cacheDir: string): boolean {
  if (!isPluginSandboxDir(dir, cacheDir)) return false
  if (!pathEntryExists(dir)) return false
  if (isPluginSandboxSymlink(dir)) {
    unlinkSymlinkOrJunction(dir)
    return true
  }
  const discarded = join(dirname(dir), `.${basename(dir)}.discarded-${process.pid}-${Date.now()}`)
  renameSync(dir, discarded)
  try {
    rmSync(discarded, { recursive: true, force: true })
  } catch (error) {
    if (!(error instanceof Error)) throw error
    log(`[plugin-sandbox] Refreshed ${dir}, but could not delete the discarded copy ${discarded}: ${error.message}`)
  }
  return true
}

/**
 * Requests a refresh of our sandbox; the next exit handler that sees it
 * removes the sandbox. The marker records the requesting pid and, once an
 * exit handler could not act on it, why - so the next start can say so
 * instead of promising "restart to apply" forever.
 */
export function markPluginSandboxStale(dir: string, cacheDir: string, reason = "", pid: number = process.pid): boolean {
  if (!isPluginSandboxDir(dir, cacheDir)) return false
  if (!existsSync(dir)) return false
  writeFileSync(join(dir, REFRESH_MARKER_FILE), `${pid}\n${reason}`)
  return true
}

export function describeUnappliedPluginSandboxRefresh(dir: string, pid: number = process.pid): string | null {
  const markerPath = join(dir, REFRESH_MARKER_FILE)
  if (!existsSync(markerPath)) return null
  const [pidLine = "", ...reasonLines] = readFileSync(markerPath, "utf-8").split("\n")
  const requester = Number(pidLine)
  if (requester === pid) return null
  const reason = reasonLines.join("\n").trim()
  if (reason) return reason
  if (Number.isInteger(requester) && requester > 0 && isProcessAlive(requester)) return null
  return "the refresh requested earlier did not run when OpenCode exited"
}

export function isPluginSandboxMarkedStale(dir: string): boolean {
  return existsSync(join(dir, REFRESH_MARKER_FILE))
}

export function acquirePluginSandboxLease(dir: string, pid: number = process.pid): void {
  const leaseDir = join(dir, LEASE_DIR)
  mkdirSync(leaseDir, { recursive: true })
  writeFileSync(join(leaseDir, String(pid)), "")
}

export function releasePluginSandboxLease(dir: string, pid: number = process.pid): void {
  rmSync(join(dir, LEASE_DIR, String(pid)), { force: true })
}

export function isProcessAlive(pid: number): boolean {
  try {
    process.kill(pid, 0)
    return true
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === "EPERM"
  }
}

function hasLiveLease(dir: string, ignorePid?: number): boolean {
  const leaseDir = join(dir, LEASE_DIR)
  if (!existsSync(leaseDir)) return false
  for (const entry of readdirSync(leaseDir)) {
    const holder = Number(entry)
    if (!Number.isInteger(holder) || holder <= 0 || holder === ignorePid) continue
    if (isProcessAlive(holder)) return true
    rmSync(join(leaseDir, entry), { force: true })
  }
  return false
}

export function hasAnyLivePluginSandboxLease(dir: string): boolean {
  return hasLiveLease(dir)
}

export function hasOtherLivePluginSandboxLease(dir: string, pid: number = process.pid): boolean {
  return hasLiveLease(dir, pid)
}
