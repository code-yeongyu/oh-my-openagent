import { existsSync, mkdirSync, renameSync, rmSync, writeFileSync } from "node:fs"
import { join } from "node:path"

import { runBunInstallWithDetails } from "../../../cli/config-manager"
import { getOpenCodeCacheDir } from "../../../shared/data-path"
import { log as defaultLog } from "../../../shared/logger"
import {
  getPluginSandboxRoot,
  getPluginSandboxSpecForDir,
  readPluginSandboxVersion,
} from "../../../shared/opencode-plugin-sandbox"
import {
  activateStagedPluginSandbox,
  pruneRetiredPluginSandboxes,
} from "../../../shared/opencode-plugin-sandbox-generations"
import { isStrictlyNewerVersion } from "./semver-compare"

let stagingNonce = 0

export interface StagePluginSandboxOptions {
  readonly sandboxDir: string
  readonly currentVersion: string
  readonly targetVersion: string
  readonly cacheDir?: string
  readonly pid?: number
  readonly runBunInstall?: typeof runBunInstallWithDetails
  readonly log?: typeof defaultLog
}

export type StagePluginSandboxResult =
  | { readonly status: "staged"; readonly installedVersion: string; readonly sandboxDir: string }
  | { readonly status: "already-staged"; readonly installedVersion: string }
  | { readonly status: "not-sandbox" }
  | { readonly status: "failed"; readonly reason: string }

function getSpecPackageName(spec: string): string | null {
  const separatorIndex = spec.indexOf("@")
  if (separatorIndex <= 0) return null
  return spec.slice(0, separatorIndex)
}

function removeDirBestEffort(dir: string): void {
  try {
    rmSync(dir, { recursive: true, force: true })
  } catch {
    return
  }
}

export async function stagePluginSandboxUpdate(options: StagePluginSandboxOptions): Promise<StagePluginSandboxResult> {
  const cacheDir = options.cacheDir ?? getOpenCodeCacheDir()
  const pid = options.pid ?? process.pid
  const runBunInstall = options.runBunInstall ?? runBunInstallWithDetails
  const logFn = options.log ?? defaultLog

  const spec = getPluginSandboxSpecForDir(options.sandboxDir, cacheDir)
  if (!spec) {
    return { status: "not-sandbox" }
  }

  const packagesDir = getPluginSandboxRoot(cacheDir)
  const entryDir = join(packagesDir, spec)
  if (!existsSync(entryDir) && !existsSync(options.sandboxDir)) {
    return { status: "failed", reason: "sandbox directory does not exist" }
  }

  const onDiskVersion = readPluginSandboxVersion(entryDir)
  if (onDiskVersion && !isStrictlyNewerVersion(onDiskVersion, options.targetVersion)) {
    pruneRetiredPluginSandboxes(cacheDir, spec)
    return { status: "already-staged", installedVersion: onDiskVersion }
  }

  const specPackageName = getSpecPackageName(spec)
  if (!specPackageName) {
    return { status: "failed", reason: `invalid sandbox spec: ${spec}` }
  }

  const nonce = `${pid}-${Date.now()}-${(stagingNonce += 1)}`
  const stagingDir = join(packagesDir, `.${spec}.staging-${nonce}`)

  try {
    mkdirSync(stagingDir, { recursive: true })
    writeFileSync(
      join(stagingDir, "package.json"),
      JSON.stringify({ dependencies: { [specPackageName]: options.targetVersion } }, null, 2),
    )

    const installResult = await runBunInstall({ outputMode: "pipe", workspaceDir: stagingDir })
    if (!installResult.success) {
      removeDirBestEffort(stagingDir)
      return { status: "failed", reason: installResult.error ?? "bun install failed" }
    }

    const installedVersion = readPluginSandboxVersion(stagingDir)
    if (
      !installedVersion ||
      !isStrictlyNewerVersion(options.currentVersion, installedVersion) ||
      isStrictlyNewerVersion(installedVersion, options.targetVersion)
    ) {
      removeDirBestEffort(stagingDir)
      return {
        status: "failed",
        reason: `staged version mismatch (expected ${options.targetVersion}, got ${installedVersion ?? "none"})`,
      }
    }

    const latestOnDisk = readPluginSandboxVersion(entryDir)
    if (latestOnDisk && !isStrictlyNewerVersion(latestOnDisk, options.targetVersion)) {
      removeDirBestEffort(stagingDir)
      pruneRetiredPluginSandboxes(cacheDir, spec)
      return { status: "already-staged", installedVersion: latestOnDisk }
    }

    const generationDir = join(packagesDir, `.${spec}.gen-${installedVersion}-${nonce}`)
    renameSync(stagingDir, generationDir)

    const activation = activateStagedPluginSandbox(entryDir, generationDir, cacheDir, pid)
    if (!activation.activated) {
      removeDirBestEffort(generationDir)
      return { status: "failed", reason: activation.reason ?? "could not activate staged sandbox" }
    }

    pruneRetiredPluginSandboxes(cacheDir, spec)
    logFn(
      `[auto-update-checker] Staged and activated OpenCode plugin sandbox ${spec} at v${installedVersion} (${generationDir})`,
    )
    return { status: "staged", installedVersion, sandboxDir: generationDir }
  } catch (error) {
    removeDirBestEffort(stagingDir)
    const message = error instanceof Error ? error.message : String(error)
    logFn(`[auto-update-checker] Failed to stage OpenCode plugin sandbox ${spec}: ${message}`)
    return { status: "failed", reason: message }
  }
}
