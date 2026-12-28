import { log } from "../../../shared/logger"
import { getOpenCodeCacheDir } from "../../../shared/data-path"
import {
  acquirePluginSandboxLease,
  describeUnappliedPluginSandboxRefresh,
  getActivePluginSandboxEntryDir,
  getPluginSandboxSpecForDir,
  hasOtherLivePluginSandboxLease,
  isPluginSandboxDir,
  isPluginSandboxMarkedStale,
  isPluginSandboxSymlink,
  markPluginSandboxStale,
  releasePluginSandboxLease,
  removePluginSandbox,
} from "../../../shared/opencode-plugin-sandbox"
import { pruneRetiredPluginSandboxes } from "../../../shared/opencode-plugin-sandbox-generations"
import { findModuleHostingWorkspace } from "./module-hosting-workspace"

/**
 * Makes "restart to apply" true for a plugin running from an OpenCode-managed
 * sandbox.
 *
 * OpenCode's `Npm.add()` serves the plugin from `<cache>/packages/<spec>/` and
 * skips resolution entirely while that sandbox exists, so a restart alone
 * reloads the same old version forever. Removing the sandbox is the only way
 * to make the next start install the channel's current version.
 *
 * Removal waits for process exit because the live session still reads from
 * that directory — bundled skills, the `./tui` export, provisioned binaries
 * and any lazily imported chunk all resolve inside it.
 *
 * Detection and removal run in different threads. In the TUI, OpenCode runs
 * the server plugin (and so this checker) inside a Worker it stops with
 * `worker.terminate()`, and a terminated Worker never emits `exit`. Only the
 * main thread, where the TUI plugin (`./tui`) lives, runs exit handlers. So the
 * checker records the request as a marker file in the sandbox, and every
 * plugin entry point loaded from a sandbox (server and TUI) registers the
 * exit handler that acts on it. A process that dies from a signal runs no
 * handler; the marker stays and the next exit applies it.
 *
 * Every OpenCode window shares the one cache, so tracking also takes a
 * per-process lease on the sandbox, and the exit handler leaves the sandbox
 * (and the request) in place while another live process holds one: the last
 * OpenCode process to exit applies the refresh.
 */

export interface SandboxRefreshDeps {
  /** Registers a callback for process exit. Defaults to `process.once("exit")`. */
  onExit?: (callback: () => void) => void
  /** The OpenCode cache root that must contain the sandbox. */
  cacheDir?: string
  /** The pid the lease is taken for. Defaults to `process.pid`. */
  pid?: number
}

const trackedSandboxDirs = new Set<string>()

/**
 * The OpenCode plugin sandbox the module at `moduleUrl` was loaded from, or
 * null for any other layout (project or global install, linked checkout,
 * source tree).
 */
export function getLoadedPluginSandboxDir(moduleUrl: string, cacheDir: string = getOpenCodeCacheDir()): string | null {
  const workspace = findModuleHostingWorkspace(moduleUrl)
  return workspace !== null && isPluginSandboxDir(workspace, cacheDir) ? workspace : null
}

function refreshMarkedSandbox(sandboxDir: string, cacheDir: string, pid: number): void {
  const spec = getPluginSandboxSpecForDir(sandboxDir, cacheDir)
  const entryDir = spec ? (getActivePluginSandboxEntryDir(sandboxDir, cacheDir) ?? sandboxDir) : sandboxDir
  try {
    releasePluginSandboxLease(sandboxDir, pid)
    if (spec) {
      pruneRetiredPluginSandboxes(cacheDir, spec, { releasingPid: pid })
    }
    if (!isPluginSandboxMarkedStale(entryDir)) return
    if (isPluginSandboxSymlink(entryDir)) {
      const removed = removePluginSandbox(entryDir, cacheDir)
      if (spec) {
        pruneRetiredPluginSandboxes(cacheDir, spec, { releasingPid: pid })
      }
      log(
        removed
          ? `[auto-update-checker] Removed stale OpenCode plugin sandbox link on exit: ${entryDir}`
          : `[auto-update-checker] OpenCode plugin sandbox already gone: ${entryDir}`,
      )
      return
    }
    if (hasOtherLivePluginSandboxLease(entryDir, pid)) {
      markPluginSandboxStale(entryDir, cacheDir, "another OpenCode window was still open", pid)
      log(
        `[auto-update-checker] Another OpenCode process still runs from ${entryDir}; the last one to exit refreshes it`,
      )
      return
    }
    const removed = removePluginSandbox(entryDir, cacheDir)
    log(
      removed
        ? `[auto-update-checker] Removed stale OpenCode plugin sandbox on exit: ${entryDir}`
        : `[auto-update-checker] OpenCode plugin sandbox already gone: ${entryDir}`,
    )
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error)
    log(`[auto-update-checker] Failed to remove OpenCode plugin sandbox ${entryDir}: ${message}`)
    // The removal is atomic, so the sandbox and its marker are intact; record
    // why, and the next start reports it instead of repeating "restart".
    try {
      markPluginSandboxStale(entryDir, cacheDir, `could not remove it: ${message}`, pid)
    } catch (markError) {
      log(`[auto-update-checker] Could not record the failed refresh of ${entryDir}:`, markError)
    }
  }
}

/** Registers the exit handler that removes the sandbox if a refresh was requested. */
export function trackPluginSandbox(sandboxDir: string, deps: SandboxRefreshDeps = {}): boolean {
  const cacheDir = deps.cacheDir ?? getOpenCodeCacheDir()
  if (!isPluginSandboxDir(sandboxDir, cacheDir)) return false
  if (trackedSandboxDirs.has(sandboxDir)) return true
  trackedSandboxDirs.add(sandboxDir)

  const pid = deps.pid ?? process.pid
  try {
    acquirePluginSandboxLease(sandboxDir, pid)
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error)
    log(`[auto-update-checker] Could not lease OpenCode plugin sandbox ${sandboxDir}: ${message}`)
  }
  const onExit = deps.onExit ?? ((callback: () => void) => process.once("exit", callback))
  onExit(() => refreshMarkedSandbox(sandboxDir, cacheDir, pid))
  return true
}

/** Entry-point helper for the server and TUI plugins: track the sandbox this bundle runs from, if any. */
export function trackLoadedPluginSandbox(moduleUrl: string = import.meta.url): void {
  try {
    const sandboxDir = getLoadedPluginSandboxDir(moduleUrl)
    if (sandboxDir) trackPluginSandbox(sandboxDir)
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error)
    log(`[auto-update-checker] Could not track the OpenCode plugin sandbox: ${message}`)
  }
}

/**
 * Requests the exit-time refresh of `sandboxDir`. Returns why an earlier
 * request was not applied (see `describeUnappliedPluginSandboxRefresh`), so the
 * caller can tell the user a plain restart will not help; null otherwise.
 */
export function scheduleOpenCodeSandboxRefreshOnExit(sandboxDir: string, deps: SandboxRefreshDeps = {}): string | null {
  const cacheDir = deps.cacheDir ?? getOpenCodeCacheDir()
  if (!isPluginSandboxDir(sandboxDir, cacheDir)) {
    log(`[auto-update-checker] Not an OpenCode plugin sandbox, leaving it alone: ${sandboxDir}`)
    return null
  }

  const pid = deps.pid ?? process.pid
  const entryDir = getActivePluginSandboxEntryDir(sandboxDir, cacheDir) ?? sandboxDir
  let unapplied: string | null
  try {
    unapplied = describeUnappliedPluginSandboxRefresh(entryDir, pid)
    markPluginSandboxStale(entryDir, cacheDir, "", pid)
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error)
    log(`[auto-update-checker] Could not request a refresh of OpenCode plugin sandbox ${entryDir}: ${message}`)
    return `could not request it: ${message}`
  }
  trackPluginSandbox(sandboxDir, { ...deps, cacheDir })
  log(`[auto-update-checker] Scheduled OpenCode plugin sandbox refresh on exit: ${entryDir}`)
  return unapplied
}
