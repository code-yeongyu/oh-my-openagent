import type { PluginInput } from "@opencode-ai/plugin"
import { log } from "../../shared/logger"
import type { AutoUpdateCheckerOptions } from "./types"
import { getBundledVersion, getCachedVersion, getLocalDevVersion } from "./checker"
import {
  runBackgroundUpdateCheck,
  type BackgroundUpdateCheckOptions,
  type BackgroundUpdateCheckResult,
} from "./hook/background-update-check"
import { trackLoadedPluginSandbox } from "./checker/sandbox-refresh"
import { scheduleDeferredStartupCheck } from "./hook/deferred-startup-check"
import { showConfigErrorsIfAny } from "./hook/config-errors-toast"
import { updateAndShowConnectedProvidersCacheStatus } from "./hook/connected-providers-status"
import { refreshModelCapabilitiesOnStartup } from "./hook/model-capabilities-status"
import { showModelCacheWarningIfNeeded } from "./hook/model-cache-warning"
import { showLocalDevToast, showVersionToast } from "./hook/startup-toasts"
import { ignoreToastError } from "./hook/ignore-toast-error"

const DEFAULT_PERIODIC_CHECK_INTERVAL_MS = 6 * 60 * 60 * 1000
const DEFAULT_RETRY_DELAYS_MS: readonly number[] = [60_000, 5 * 60_000, 15 * 60_000, 60 * 60_000]

type BackgroundUpdateCheckFn = (
  ctx: PluginInput,
  autoUpdate: boolean,
  getToastMessage: (isUpdate: boolean, latestVersion?: string) => string,
  options?: BackgroundUpdateCheckOptions,
) => Promise<BackgroundUpdateCheckResult | void>

interface AutoUpdateCheckerDeps {
  getBundledVersion?: typeof getBundledVersion
  getCachedVersion: typeof getCachedVersion
  getLocalDevVersion: typeof getLocalDevVersion
  showConfigErrorsIfAny: typeof showConfigErrorsIfAny
  updateAndShowConnectedProvidersCacheStatus: typeof updateAndShowConnectedProvidersCacheStatus
  refreshModelCapabilitiesOnStartup: typeof refreshModelCapabilitiesOnStartup
  showModelCacheWarningIfNeeded: typeof showModelCacheWarningIfNeeded
  showLocalDevToast: typeof showLocalDevToast
  showVersionToast: typeof showVersionToast
  runBackgroundUpdateCheck: BackgroundUpdateCheckFn
  log: typeof log
  /** Registers the exit-time sandbox refresh for this process (see checker/sandbox-refresh.ts). */
  trackLoadedPluginSandbox?: () => void
  scheduleTimer?: (callback: () => void, delayMs: number) => () => void
  periodicCheckIntervalMs?: number
  retryDelaysMs?: readonly number[]
}

function defaultScheduleTimer(callback: () => void, delayMs: number): () => void {
  const timeout = setTimeout(callback, delayMs)
  timeout.unref?.()
  return () => {
    clearTimeout(timeout)
  }
}

const defaultDeps: AutoUpdateCheckerDeps = {
  getBundledVersion,
  getCachedVersion,
  getLocalDevVersion,
  showConfigErrorsIfAny,
  updateAndShowConnectedProvidersCacheStatus,
  refreshModelCapabilitiesOnStartup,
  showModelCacheWarningIfNeeded,
  showLocalDevToast,
  showVersionToast,
  runBackgroundUpdateCheck,
  log,
  trackLoadedPluginSandbox: () => trackLoadedPluginSandbox(),
  scheduleTimer: defaultScheduleTimer,
  periodicCheckIntervalMs: DEFAULT_PERIODIC_CHECK_INTERVAL_MS,
  retryDelaysMs: DEFAULT_RETRY_DELAYS_MS,
}

export function createAutoUpdateCheckerHook(
  ctx: PluginInput,
  options: AutoUpdateCheckerOptions = {},
  deps: AutoUpdateCheckerDeps = defaultDeps,
) {
  const { showStartupToast = true, isSisyphusEnabled = false, autoUpdate = true, modelCapabilities } = options
  const isCliRunMode = process.env.OPENCODE_CLI_RUN_MODE === "true"
  const scheduleTimer = deps.scheduleTimer ?? defaultScheduleTimer
  const periodicCheckIntervalMs = deps.periodicCheckIntervalMs ?? DEFAULT_PERIODIC_CHECK_INTERVAL_MS
  const retryDelaysMs = deps.retryDelaysMs ?? DEFAULT_RETRY_DELAYS_MS
  deps.trackLoadedPluginSandbox?.()

  const getToastMessage = (isUpdate: boolean, latestVersion?: string): string => {
    if (isSisyphusEnabled) {
      return isUpdate
        ? `Sisyphus on steroids is steering OpenCode.\nv${latestVersion} available. Restart to apply.`
        : "Sisyphus on steroids is steering OpenCode."
    }
    return isUpdate
      ? `OpenCode is now on Steroids. oMoMoMoMo...\nv${latestVersion} available. Restart OpenCode to apply.`
      : "OpenCode is now on Steroids. oMoMoMoMo..."
  }

  let disposed = false
  let hasChecked = false
  let hasScheduled = false
  let consecutiveFailures = 0
  let lastNotifiedKey: string | null = null
  let cancelStartupTimer: (() => void) | null = null
  let cancelRecheckTimer: (() => void) | null = null

  const shouldNotify = (noticeKey: string): boolean => {
    if (lastNotifiedKey === noticeKey) return false
    lastNotifiedKey = noticeKey
    return true
  }

  const scheduleNextRecheck = (delayMs: number): void => {
    if (disposed || delayMs <= 0) return
    cancelRecheckTimer?.()
    cancelRecheckTimer = scheduleTimer(() => {
      cancelRecheckTimer = null
      if (disposed) return
      void runUpdateCheckCycle()
    }, delayMs)
  }

  const getRetryDelayMs = (): number => {
    if (retryDelaysMs.length === 0) return periodicCheckIntervalMs
    const index = Math.min(Math.max(consecutiveFailures - 1, 0), retryDelaysMs.length - 1)
    return retryDelaysMs[index] ?? periodicCheckIntervalMs
  }

  const runUpdateCheckCycle = async (): Promise<void> => {
    if (disposed) return
    try {
      const result = await deps.runBackgroundUpdateCheck(ctx, autoUpdate, getToastMessage, { shouldNotify })
      if (disposed) return
      if (result?.status === "fetch-failed") {
        consecutiveFailures += 1
        scheduleNextRecheck(getRetryDelayMs())
        return
      }
      if (result?.status === "skipped") {
        return
      }
      consecutiveFailures = 0
      scheduleNextRecheck(periodicCheckIntervalMs)
    } catch (err) {
      deps.log("[auto-update-checker] Background update check failed:", err)
      if (disposed) return
      consecutiveFailures += 1
      scheduleNextRecheck(getRetryDelayMs())
    }
  }

  const scheduleStartup = (): void => {
    if (isCliRunMode || disposed || hasChecked || hasScheduled) return
    hasScheduled = true

    const cancel = scheduleDeferredStartupCheck(() => {
      cancelStartupTimer = null
      if (disposed) return
      hasChecked = true
      void (async () => {
        try {
          const bundledVersion = deps.getBundledVersion?.()
          const localDevVersion = deps.getLocalDevVersion(ctx.directory)
          // Banner reflects the bundled (build-time) version so it never drifts
          // from `--version`, even if a stale cache copy lingers in OpenCode's
          // plugin sandbox. Background update-check still uses `getCachedVersion()`
          // because that's the artifact we're comparing against npm's `latest`.
          // getBundledVersion is optional so injected-deps callers built before
          // it existed keep the legacy cached-version banner instead of crashing.
          const displayVersion = localDevVersion ?? bundledVersion ?? deps.getCachedVersion()

          await deps.showConfigErrorsIfAny(ctx)
          await deps.updateAndShowConnectedProvidersCacheStatus(ctx)
          await deps.refreshModelCapabilitiesOnStartup(modelCapabilities)
          await deps.showModelCacheWarningIfNeeded(ctx)

          if (disposed) return

          if (localDevVersion) {
            if (showStartupToast) {
              deps.showLocalDevToast(ctx, displayVersion, isSisyphusEnabled).catch(ignoreToastError)
            }
            deps.log("[auto-update-checker] Local development mode")
            return
          }

          if (showStartupToast) {
            deps.showVersionToast(ctx, displayVersion, getToastMessage(false)).catch(ignoreToastError)
          }

          await runUpdateCheckCycle()
        } catch (err) {
          deps.log("[auto-update-checker] Deferred startup check failed:", err)
        }
      })()
    })

    if (typeof cancel === "function") {
      cancelStartupTimer = cancel
    }
  }

  scheduleStartup()

  return {
    event: (_input: { event: { type: string; properties?: unknown } }) => {
      scheduleStartup()
    },
    dispose: (): void => {
      disposed = true
      cancelStartupTimer?.()
      cancelStartupTimer = null
      cancelRecheckTimer?.()
      cancelRecheckTimer = null
    },
  }
}
