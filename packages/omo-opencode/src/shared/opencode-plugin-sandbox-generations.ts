import { existsSync, lstatSync, readdirSync, readlinkSync, renameSync, rmSync, symlinkSync } from "node:fs"
import { basename, dirname, join, resolve } from "node:path"

import { log } from "./logger"
import {
  canonicalizeSandboxPath,
  getPluginSandboxRoot,
  hasAnyLivePluginSandboxLease,
  isPluginSandboxDir,
  isProcessAlive,
  parseVersionedPluginSandboxName,
  releasePluginSandboxLease,
  toPluginSandboxSpec,
  unlinkSymlinkOrJunction,
} from "./opencode-plugin-sandbox"

const STAGING_SANDBOX_RE = /^\.(.+)\.staging-(\d+)-.+$/

export interface ActivateStagedPluginSandboxResult {
  readonly activated: boolean
  readonly retiredDir?: string
  readonly reason?: string
}

export interface PruneRetiredPluginSandboxesOptions {
  readonly releasingPid?: number
}

function createSandboxLink(targetDir: string, linkPath: string): void {
  if (process.platform === "win32") {
    symlinkSync(targetDir, linkPath, "junction")
    return
  }
  symlinkSync(basename(targetDir), linkPath, "dir")
}

function readSymlinkTargetPath(linkPath: string): string | null {
  try {
    const target = readlinkSync(linkPath)
    return resolve(dirname(linkPath), target)
  } catch {
    return null
  }
}

export function activateStagedPluginSandbox(
  entryDir: string,
  stagedDir: string,
  cacheDir: string,
  pid: number = process.pid,
): ActivateStagedPluginSandboxResult {
  const entrySpec = toPluginSandboxSpec(basename(entryDir))
  const parsedStaged = parseVersionedPluginSandboxName(basename(stagedDir))
  if (
    entrySpec === null ||
    !isPluginSandboxDir(entryDir, cacheDir) ||
    !isPluginSandboxDir(stagedDir, cacheDir) ||
    parsedStaged?.kind !== "gen" ||
    parsedStaged.spec !== entrySpec ||
    !existsSync(stagedDir)
  ) {
    return { activated: false, reason: "invalid sandbox activation target" }
  }

  let entryStat: ReturnType<typeof lstatSync> | null = null
  try {
    entryStat = lstatSync(entryDir)
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") {
      const message = error instanceof Error ? error.message : String(error)
      return { activated: false, reason: message }
    }
  }

  if (entryStat === null) {
    try {
      createSandboxLink(stagedDir, entryDir)
      return { activated: true }
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error)
      return { activated: false, reason: message }
    }
  }

  if (entryStat.isSymbolicLink()) {
    const previousTarget = readSymlinkTargetPath(entryDir)
    if (process.platform === "win32") {
      try {
        unlinkSymlinkOrJunction(entryDir)
        createSandboxLink(stagedDir, entryDir)
        return { activated: true, ...(previousTarget ? { retiredDir: previousTarget } : {}) }
      } catch (error) {
        if (previousTarget && existsSync(previousTarget)) {
          try {
            createSandboxLink(previousTarget, entryDir)
          } catch (restoreError) {
            log(`[plugin-sandbox] Failed to restore sandbox link ${entryDir}:`, restoreError)
          }
        }
        const message = error instanceof Error ? error.message : String(error)
        return { activated: false, reason: message }
      }
    }

    const tempLink = join(dirname(entryDir), `.${entrySpec}.link-${pid}-${Date.now()}`)
    try {
      createSandboxLink(stagedDir, tempLink)
      renameSync(tempLink, entryDir)
      return { activated: true, ...(previousTarget ? { retiredDir: previousTarget } : {}) }
    } catch (error) {
      rmSync(tempLink, { force: true })
      const message = error instanceof Error ? error.message : String(error)
      return { activated: false, reason: message }
    }
  }

  const retiredDir = join(dirname(entryDir), `.${entrySpec}.retired-${pid}-${Date.now()}`)
  try {
    renameSync(entryDir, retiredDir)
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error)
    return { activated: false, reason: message }
  }

  try {
    createSandboxLink(stagedDir, entryDir)
    return { activated: true, retiredDir }
  } catch (error) {
    try {
      renameSync(retiredDir, entryDir)
    } catch (rollbackError) {
      log(`[plugin-sandbox] Failed to roll back retired sandbox ${retiredDir}:`, rollbackError)
    }
    const message = error instanceof Error ? error.message : String(error)
    return { activated: false, reason: message }
  }
}

export function pruneRetiredPluginSandboxes(
  cacheDir: string,
  spec: string,
  options: PruneRetiredPluginSandboxesOptions = {},
): readonly string[] {
  if (toPluginSandboxSpec(spec) === null) return []
  const packagesDir = getPluginSandboxRoot(cacheDir)
  if (!existsSync(packagesDir)) return []

  const entryDir = join(packagesDir, spec)
  const activeRealPath = existsSync(entryDir) ? canonicalizeSandboxPath(entryDir) : null
  const removed: string[] = []

  for (const name of readdirSync(packagesDir)) {
    const candidateDir = join(packagesDir, name)
    const parsed = parseVersionedPluginSandboxName(name)
    if (parsed && parsed.spec === spec) {
      if (activeRealPath !== null && canonicalizeSandboxPath(candidateDir) === activeRealPath) {
        continue
      }
      if (options.releasingPid !== undefined) {
        try {
          releasePluginSandboxLease(candidateDir, options.releasingPid)
        } catch (error) {
          log(`[plugin-sandbox] Could not release lease in retired sandbox ${candidateDir}:`, error)
        }
      }
      if (hasAnyLivePluginSandboxLease(candidateDir)) continue
      try {
        rmSync(candidateDir, { recursive: true, force: true })
        removed.push(candidateDir)
      } catch (error) {
        log(`[plugin-sandbox] Could not prune retired sandbox ${candidateDir}:`, error)
      }
      continue
    }

    const stagingMatch = STAGING_SANDBOX_RE.exec(name)
    if (stagingMatch && stagingMatch[1] === spec) {
      const ownerPid = Number(stagingMatch[2])
      if (Number.isInteger(ownerPid) && ownerPid > 0 && isProcessAlive(ownerPid)) continue
      try {
        rmSync(candidateDir, { recursive: true, force: true })
        removed.push(candidateDir)
      } catch (error) {
        log(`[plugin-sandbox] Could not prune orphaned staging dir ${candidateDir}:`, error)
      }
    }
  }

  return removed
}
