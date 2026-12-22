import type { PluginInput } from "@opencode-ai/plugin"
import { existsSync } from "node:fs"
import { join } from "node:path"
import { runBunInstallWithDetails } from "../../../cli/config-manager"
import { log } from "../../../shared/logger"
import { getOpenCodeCacheDir, getOpenCodeConfigPaths } from "../../../shared"
import { invalidatePackage } from "../cache"
import { PACKAGE_NAME } from "../constants"
import { extractChannel } from "../version-channel"
import { findPluginEntry, getCachedVersion, getLatestVersion, syncCachePackageJsonToIntent } from "../checker"
import { findModuleHostingWorkspace } from "../checker/module-hosting-workspace"
import { scheduleOpenCodeSandboxRefreshOnExit } from "../checker/sandbox-refresh"
import { stagePluginSandboxUpdate } from "../checker/sandbox-stage"
import { isStrictlyNewerVersion } from "../checker/semver-compare"
import { showAutoUpdatedToast, showUpdateAvailableToast } from "./update-toasts"

/**
 * Walk up from this module's location to the host workspace that owns the
 * installed `node_modules/<pkg>` entry. Returns `null` when the module is not
 * running from an `npm install`-style layout (e.g. local source-tree dev).
 *
 * When OpenCode loads the plugin via `Npm.add()`, this resolves to the
 * per-spec sandbox (`<CACHE_ROOT>/packages/<sanitized-spec>/`), which is the
 * directory OpenCode actually reads on next restart. The flat
 * `<CACHE_ROOT>/packages/` path that the legacy update flow writes to never
 * intersects that sandbox — see #4318.
 */
function defaultGetModuleHostingWorkspace(): string | null {
  try {
    return findModuleHostingWorkspace(import.meta.url)
  } catch (error) {
    if (error instanceof Error) {
      return null
    }
    return null
  }
}

type BackgroundUpdateCheckDeps = {
  existsSync: typeof existsSync
  join: typeof join
  runBunInstallWithDetails: typeof runBunInstallWithDetails
  log: typeof log
  getOpenCodeCacheDir: typeof getOpenCodeCacheDir
  getOpenCodeConfigPaths: typeof getOpenCodeConfigPaths
  invalidatePackage: typeof invalidatePackage
  extractChannel: typeof extractChannel
  findPluginEntry: typeof findPluginEntry
  getCachedVersion: typeof getCachedVersion
  getLatestVersion: typeof getLatestVersion
  syncCachePackageJsonToIntent: typeof syncCachePackageJsonToIntent
  showUpdateAvailableToast: typeof showUpdateAvailableToast
  showAutoUpdatedToast: typeof showAutoUpdatedToast
  /**
   * Returns the workspace directory hosting the currently loaded plugin
   * module, or `null` if the plugin is not running from a standard install
   * layout. Used to detect OpenCode-managed sandboxes (see #4318).
   */
  getModuleHostingWorkspace: () => string | null
  /**
   * Schedules removal of an OpenCode-managed plugin sandbox so the next
   * OpenCode start re-installs the channel's current version. Deferred to
   * process exit by default so the running session keeps its files (see
   * checker/sandbox-refresh.ts). Returns why an earlier refresh was not
   * applied, or null.
   */
  scheduleSandboxRefresh: (sandboxDir: string) => string | null
  stageSandboxUpdate: typeof stagePluginSandboxUpdate
}

export interface BackgroundUpdateCheckResult {
  readonly status: "up-to-date" | "update-available" | "updated" | "fetch-failed" | "skipped"
  readonly latestVersion?: string
  readonly noticeKey?: string
}

export interface BackgroundUpdateCheckOptions {
  readonly shouldNotify?: (noticeKey: string) => boolean
}

type BackgroundUpdateCheckRunner = (
  ctx: PluginInput,
  autoUpdate: boolean,
  getToastMessage: (isUpdate: boolean, latestVersion?: string) => string,
  options?: BackgroundUpdateCheckOptions,
) => Promise<BackgroundUpdateCheckResult>

function getCacheWorkspaceDir(deps: BackgroundUpdateCheckDeps): string {
  return deps.join(deps.getOpenCodeCacheDir(), "packages")
}

const defaultDeps: BackgroundUpdateCheckDeps = {
  existsSync,
  join,
  runBunInstallWithDetails,
  log,
  getOpenCodeCacheDir,
  getOpenCodeConfigPaths,
  invalidatePackage,
  extractChannel,
  findPluginEntry,
  getCachedVersion,
  getLatestVersion,
  syncCachePackageJsonToIntent,
  showUpdateAvailableToast,
  showAutoUpdatedToast,
  getModuleHostingWorkspace: defaultGetModuleHostingWorkspace,
  scheduleSandboxRefresh: scheduleOpenCodeSandboxRefreshOnExit,
  stageSandboxUpdate: stagePluginSandboxUpdate,
}

function getPinnedVersionToastMessage(latestVersion: string): string {
  return `Update available: ${latestVersion} (version pinned, update manually)`
}

function getUnappliedRefreshToastMessage(latestVersion: string, reason: string, sandboxDir: string): string {
  return `v${latestVersion} available, but the last restart could not apply it (${reason}). Close every OpenCode window and start it again; if this notice returns, delete ${sandboxDir} (known issue #5367).`
}

/**
 * The plugin runs from an OpenCode-managed sandbox (`Npm.add()`-installed
 * `<CACHE_ROOT>/packages/<sanitized-spec>/`) whenever the module-hosting
 * workspace is **outside** both the flat cache workspace and the host
 * `configDir`. In that mode, OMO cannot reliably rewrite the install — even
 * if `bun install` succeeds against the flat cache path, OpenCode reads from
 * the sandbox on next restart and the version never switches (#4318).
 */
function isOpenCodeManagedSandbox(moduleWorkspace: string | null, cacheWorkspace: string, configDir: string): boolean {
  if (!moduleWorkspace) return false
  if (moduleWorkspace === cacheWorkspace) return false
  if (moduleWorkspace === configDir) return false
  return true
}

/**
 * Resolves the active install workspace.
 * Same logic as doctor check: prefer config-dir if installed, fall back to cache-dir.
 */
function resolveActiveInstallWorkspace(deps: BackgroundUpdateCheckDeps): string {
  const configPaths = deps.getOpenCodeConfigPaths({ binary: "opencode" })
  const cacheDir = getCacheWorkspaceDir(deps)

  const configInstallPath = deps.join(configPaths.configDir, "node_modules", PACKAGE_NAME, "package.json")
  const cacheInstallPath = deps.join(cacheDir, "node_modules", PACKAGE_NAME, "package.json")

  // Prefer config-dir if installed there, otherwise fall back to cache-dir
  if (deps.existsSync(configInstallPath)) {
    deps.log(`[auto-update-checker] Active workspace: config-dir (${configPaths.configDir})`)
    return configPaths.configDir
  }

  if (deps.existsSync(cacheInstallPath)) {
    deps.log(`[auto-update-checker] Active workspace: cache-dir (${cacheDir})`)
    return cacheDir
  }

  const cachePackageJsonPath = deps.join(cacheDir, "package.json")
  if (deps.existsSync(cachePackageJsonPath)) {
    deps.log(`[auto-update-checker] Active workspace: cache-dir (${cacheDir}, package.json present)`)
    return cacheDir
  }

  // Default to config-dir if neither exists (matches doctor behavior)
  deps.log(`[auto-update-checker] Active workspace: config-dir (default, no install detected)`)
  return configPaths.configDir
}

async function runBunInstallSafe(workspaceDir: string, deps: BackgroundUpdateCheckDeps): Promise<boolean> {
  try {
    const result = await deps.runBunInstallWithDetails({ outputMode: "pipe", workspaceDir })
    if (!result.success && result.error) {
      deps.log("[auto-update-checker] bun install error:", result.error)
    }
    return result.success
  } catch (err) {
    const errorMessage = err instanceof Error ? err.message : String(err)
    deps.log("[auto-update-checker] bun install error:", errorMessage)
    return false
  }
}

async function primeCacheWorkspace(activeWorkspace: string, deps: BackgroundUpdateCheckDeps): Promise<boolean> {
  const cacheWorkspace = getCacheWorkspaceDir(deps)
  if (activeWorkspace === cacheWorkspace) {
    return true
  }

  deps.log(`[auto-update-checker] Priming cache workspace after install: ${cacheWorkspace}`)
  return runBunInstallSafe(cacheWorkspace, deps)
}

export function createBackgroundUpdateCheckRunner(
  overrides: Partial<BackgroundUpdateCheckDeps> = {},
): BackgroundUpdateCheckRunner {
  const deps = { ...defaultDeps, ...overrides }

  return async function runBackgroundUpdateCheck(
    ctx: PluginInput,
    autoUpdate: boolean,
    getToastMessage: (isUpdate: boolean, latestVersion?: string) => string,
    options?: BackgroundUpdateCheckOptions,
  ): Promise<BackgroundUpdateCheckResult> {
    const shouldNotify = (noticeKey: string): boolean => options?.shouldNotify?.(noticeKey) ?? true

    const pluginInfo = deps.findPluginEntry(ctx.directory)
    if (!pluginInfo) {
      deps.log("[auto-update-checker] Plugin not found in config")
      return { status: "skipped" }
    }

    const cachedVersion = deps.getCachedVersion()
    const currentVersion = cachedVersion ?? pluginInfo.pinnedVersion
    if (!currentVersion) {
      deps.log("[auto-update-checker] No version found (cached or pinned)")
      return { status: "skipped" }
    }

    const channel = deps.extractChannel(pluginInfo.pinnedVersion ?? currentVersion)
    const latestVersion = await deps.getLatestVersion(channel)
    if (!latestVersion) {
      deps.log("[auto-update-checker] Failed to fetch latest version for channel:", channel)
      return { status: "fetch-failed" }
    }

    if (!isStrictlyNewerVersion(currentVersion, latestVersion)) {
      // Equal means already current; a newer loaded version means the registry
      // tag lags behind a local/newer install — never offer a downgrade.
      deps.log(
        `[auto-update-checker] No newer version for channel ${channel} (current: ${currentVersion}, registry: ${latestVersion})`,
      )
      return { status: "up-to-date" }
    }

    deps.log(`[auto-update-checker] Update available (${channel}): ${currentVersion} → ${latestVersion}`)

    if (!autoUpdate) {
      const noticeKey = `notify-only:${latestVersion}`
      if (shouldNotify(noticeKey)) {
        await deps.showUpdateAvailableToast(ctx, latestVersion, getToastMessage)
      }
      deps.log("[auto-update-checker] Auto-update disabled, notification only")
      return { status: "update-available", latestVersion, noticeKey }
    }

    if (pluginInfo.isPinned) {
      const noticeKey = `pinned:${latestVersion}`
      if (shouldNotify(noticeKey)) {
        await deps.showUpdateAvailableToast(ctx, latestVersion, () => getPinnedVersionToastMessage(latestVersion))
      }
      deps.log(
        `[auto-update-checker] User-pinned version detected (${pluginInfo.entry}), skipping auto-update. Notification only.`,
      )
      return { status: "update-available", latestVersion, noticeKey }
    }

    // #4318/#5367/#17606: Detect OpenCode-managed sandbox installs and skip the
    // legacy flat-cache install flow. OpenCode's `Npm.add()` reads the plugin
    // from `<CACHE_ROOT>/packages/<sanitized-spec>/node_modules/<pkg>/`.
    // Stage the new version into a sibling versioned sandbox directory and
    // switch the spec symlink so the next OpenCode start loads it immediately
    // even while other OpenCode processes stay running. Fall back to exit-time
    // sandbox invalidation when staging or activation cannot complete.
    const moduleWorkspace = deps.getModuleHostingWorkspace()
    const cacheRoot = deps.getOpenCodeCacheDir()
    if (
      isOpenCodeManagedSandbox(
        moduleWorkspace,
        getCacheWorkspaceDir(deps),
        deps.getOpenCodeConfigPaths({ binary: "opencode" }).configDir,
      )
    ) {
      if (moduleWorkspace) {
        const staged = await deps.stageSandboxUpdate({
          sandboxDir: moduleWorkspace,
          cacheDir: cacheRoot,
          currentVersion,
          targetVersion: latestVersion,
          runBunInstall: deps.runBunInstallWithDetails,
          log: deps.log,
        })
        if (staged.status === "staged" || staged.status === "already-staged") {
          const noticeKey = `sandbox-staged:${staged.installedVersion}`
          if (shouldNotify(noticeKey)) {
            await deps.showAutoUpdatedToast(ctx, currentVersion, staged.installedVersion)
          }
          deps.log(
            `[auto-update-checker] OpenCode-managed sandbox ready at v${staged.installedVersion} (${staged.status}); restart OpenCode to apply.`,
          )
          return { status: "updated", latestVersion: staged.installedVersion, noticeKey }
        }
      }

      const unapplied = moduleWorkspace ? deps.scheduleSandboxRefresh(moduleWorkspace) : null
      const noticeKey = unapplied
        ? `sandbox-unapplied:${latestVersion}:${unapplied}`
        : `sandbox-deferred:${latestVersion}`
      if (shouldNotify(noticeKey)) {
        await deps.showUpdateAvailableToast(
          ctx,
          latestVersion,
          unapplied && moduleWorkspace
            ? () => getUnappliedRefreshToastMessage(latestVersion, unapplied, moduleWorkspace)
            : getToastMessage,
        )
      }
      deps.log(
        `[auto-update-checker] OpenCode-managed sandbox detected (${moduleWorkspace}); sandbox refresh scheduled for exit. See #4318/#5367.`,
      )
      return { status: "update-available", latestVersion, noticeKey }
    }

    const syncResult = deps.syncCachePackageJsonToIntent(pluginInfo)
    if (syncResult.error) {
      deps.log(`[auto-update-checker] Sync failed with error: ${syncResult.error}`, syncResult.message)
      const noticeKey = `sync-failed:${latestVersion}`
      if (shouldNotify(noticeKey)) {
        await deps.showUpdateAvailableToast(ctx, latestVersion, getToastMessage)
      }
      return { status: "update-available", latestVersion, noticeKey }
    }

    deps.invalidatePackage(PACKAGE_NAME)
    const activeWorkspace = resolveActiveInstallWorkspace(deps)
    const installSuccess = await runBunInstallSafe(activeWorkspace, deps)

    if (installSuccess) {
      const cachePrimed = await primeCacheWorkspace(activeWorkspace, deps)
      if (!cachePrimed) {
        const noticeKey = `cache-prime-failed:${latestVersion}`
        if (shouldNotify(noticeKey)) {
          await deps.showUpdateAvailableToast(ctx, latestVersion, getToastMessage)
        }
        deps.log("[auto-update-checker] cache workspace priming failed after install")
        return { status: "update-available", latestVersion, noticeKey }
      }

      const noticeKey = `updated:${latestVersion}`
      if (shouldNotify(noticeKey)) {
        await deps.showAutoUpdatedToast(ctx, currentVersion, latestVersion)
      }
      deps.log(`[auto-update-checker] Update installed: ${currentVersion} → ${latestVersion}`)
      return { status: "updated", latestVersion, noticeKey }
    }

    const noticeKey = `install-failed:${latestVersion}`
    if (shouldNotify(noticeKey)) {
      await deps.showUpdateAvailableToast(ctx, latestVersion, getToastMessage)
    }
    deps.log("[auto-update-checker] bun install failed; update not installed (falling back to notification-only)")
    return { status: "update-available", latestVersion, noticeKey }
  }
}

export const runBackgroundUpdateCheck = createBackgroundUpdateCheckRunner()
