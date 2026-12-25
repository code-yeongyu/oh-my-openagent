import { existsSync, rmSync } from "node:fs"
import { setTimeout } from "node:timers/promises"
import { type AccountShowResult, type AccountState, accountStateNotice, classifyAccountShow } from "./account-state.ts"
import { type DeviceService, deviceServiceEndpointPath, LocalApiError, type Status } from "./device-service.ts"
import { connectOrNotRunning } from "./hand-device-keys.ts"
import { join } from "node:path"
import { DEVICE_IDENTITY_FILE } from "./background-setup.ts"
import type { InstallOutcome } from "./install.ts"
import { compareVersions } from "./release/version.ts"
import { deviceServiceOwnerRuns } from "./state-dir-owner.ts"

const BOOTSTRAP_STOPPED_EXIT = 3

export type BootstrapStopState =
  | "signed_out"
  | "keychain_locked"
  | "store_unavailable"
  | "service_degraded"
  /** The pinned release is not on the release origin yet (#12656); nothing for the user to act on at start-up. */
  | "not_published"
  | "account_unavailable"
  | "update_required"
  /** A newer verified release is already installed; the install refused to replace it with this omo's older pin (omo#13114). */
  | "newer_installed"

export type BootstrapOutcome =
  | { readonly kind: "connected"; readonly status: Status; readonly service: DeviceService }
  | {
      readonly kind: "stopped"
      readonly state: BootstrapStopState
      readonly notice: string
      readonly exitCode: typeof BOOTSTRAP_STOPPED_EXIT
      /** The install changed nothing because this machine's service manager could not confirm it (install.ts). */
      readonly suppressed?: true
      /** The install's reason token (install.ts), when the install is what stopped. */
      readonly reason?: string
    }

export type BootstrapDependencies = {
  /** `omo account show`; nothing else runs unless it reports signed in. */
  readonly accountShow: () => Promise<AccountShowResult>
  readonly stateDir: string
  /** The device service version this omo build pins; an older running service is replaced. */
  readonly pinVersion: string
  readonly install: () => Promise<InstallOutcome>
  readonly connect: () => Promise<DeviceService>
  readonly refresher: { readonly binaryPath: string; readonly version: string }
  readonly agentDir: string
  /** This host's platform; a test passes another. */
  readonly platform?: NodeJS.Platform
  /** Whether relayd's own process holds the state dir (state-dir-owner.ts); a test passes its own. */
  readonly ownerRuns?: () => boolean
  /** The waits before each re-probe of a service that is not running (ABSENCE_RECHECK_MS); a test passes zeros. */
  readonly absenceRecheckMs?: readonly number[]
}

const ACCOUNT_STOP: Readonly<Record<Exclude<AccountState["kind"], "signed_in">, BootstrapStopState>> = {
  signed_out: "signed_out",
  held_by_device_service: "signed_out",
  device_service_unavailable: "service_degraded",
  keychain_locked: "keychain_locked",
  // No credential store means no proof of a sign-in either: its own state, so a caller can tell it from a broken service.
  store_unavailable: "store_unavailable",
  account_unavailable: "account_unavailable",
}

const stopped = (state: BootstrapStopState, notice: string): BootstrapOutcome => ({
  kind: "stopped",
  state,
  notice,
  exitCode: BOOTSTRAP_STOPPED_EXIT,
})

const isHandshakeTimeout = (error: unknown): boolean =>
  error instanceof LocalApiError && error.code === "handshake_timeout"

/** The re-probes a not-running answer must outlast before the service counts as absent: 0.5 s, 1 s, 2 s apart. */
const ABSENCE_RECHECK_MS = [500, 1_000, 2_000]

/**
 * A not-running answer: its socket is gone (POSIX) or its loopback port refuses or resets (Windows), or, on Windows, a
 * handshake that never completes (a stale endpoint.json port may have been taken by another program). On POSIX a
 * handshake timeout means the owner accepted the connection, alive but slow (for example busy right after a restart).
 */
const isNotRunning = (error: unknown, platform: NodeJS.Platform): boolean =>
  (error instanceof Error &&
    "code" in error &&
    ["ENOENT", "ECONNREFUSED", "ECONNRESET"].includes(String(error.code))) ||
  (platform === "win32" && isHandshakeTimeout(error))

const RUNNING_UNREACHABLE_NOTICE =
  "The OmO device service is running but did not answer. Try again; if it keeps failing, report it with /bug."

const failureNotice = (error: unknown): string =>
  error instanceof LocalApiError
    ? (error.action ??
      `The OmO device service did not answer as expected (${error.reason}). Try again; if it keeps failing, report it with /bug.`)
    : "The OmO device service could not be reached. Try again; if it keeps failing, report it with /bug."

// One look at the endpoint: the service, "not_running", or the outcome that stops the bootstrap, such as a service that
// cannot prove the per-boot token. A slow owner (POSIX handshake timeout) gets one more try before it stops as degraded.
const look = async (
  deps: BootstrapDependencies,
  platform: NodeJS.Platform,
): Promise<DeviceService | "not_running" | BootstrapOutcome> => {
  if (!existsSync(deviceServiceEndpointPath(deps.stateDir))) return "not_running"
  try {
    return await deps.connect()
  } catch (first) {
    if (isNotRunning(first, platform)) return "not_running"
    if (!isHandshakeTimeout(first)) return stopped("service_degraded", failureNotice(first))
    try {
      return await deps.connect()
    } catch (error) {
      return isNotRunning(error, platform) ? "not_running" : stopped("service_degraded", failureNotice(error))
    }
  }
}

/**
 * A running service at the pin or newer, "absent" when none runs (or an older one does, which install replaces), or the
 * outcome that stops the bootstrap. omo#15963, omo#16092: absent is proven, never read from one answer. A not-running
 * answer is asked again across ABSENCE_RECHECK_MS, and one that persists is absent only when relayd's own process no
 * longer holds the state dir (owner.info, checked by its image); while it does, the service is running but not
 * answering, and installing over it fails on Windows (its locked program: copy_failed, then upgrade_shutdown_timeout).
 */
const connectCurrent = async (deps: BootstrapDependencies): Promise<DeviceService | "absent" | BootstrapOutcome> => {
  const platform = deps.platform ?? process.platform
  let current = await look(deps, platform)
  for (const wait of deps.absenceRecheckMs ?? ABSENCE_RECHECK_MS) {
    if (current !== "not_running") break
    await setTimeout(wait)
    current = await look(deps, platform)
  }
  if (current === "not_running") {
    const ownerRuns = deps.ownerRuns ?? (() => deviceServiceOwnerRuns(deps.stateDir, platform))
    return ownerRuns() ? stopped("service_degraded", RUNNING_UNREACHABLE_NOTICE) : "absent"
  }
  if ("kind" in current) return current
  if (compareVersions(current.serviceVersion, deps.pinVersion) >= 0) return current
  current.close()
  return "absent"
}

const connectInstalled = async (deps: BootstrapDependencies): Promise<DeviceService | BootstrapOutcome> => {
  const current = await connectCurrent(deps)
  if (current !== "absent") return current
  const installed = await deps.install()
  if (!installed.ok)
    return {
      ...stopped(installed.state, installed.action),
      ...(installed.suppressed ? { suppressed: true as const } : {}),
      ...(installed.reason === undefined ? {} : { reason: installed.reason }),
    }
  try {
    return await deps.connect()
  } catch (error) {
    return stopped("service_degraded", failureNotice(error))
  }
}

/**
 * The device service bootstrap of every omo start: `omo account show` first; only when signed in, ensure the pinned
 * service is installed, connect (mutual proof), register the refresher, register this agent dir, and read the status.
 * It reads no credential and adopts nothing (design D r9 section 3): device keys reach the service only from a
 * credential a client already holds in memory for its own work (a fresh sign-in, or the memory device session).
 */
export const bootstrapDeviceService = async (deps: BootstrapDependencies): Promise<BootstrapOutcome> => {
  const account = classifyAccountShow(await deps.accountShow())
  if (account.kind !== "signed_in") return stopped(ACCOUNT_STOP[account.kind], accountStateNotice(account) ?? "")
  const service = await connectInstalled(deps)
  if ("kind" in service) return service
  try {
    await service.registerRefresher(deps.refresher.binaryPath, deps.refresher.version)
    await service.registerEndpoints(deps.agentDir)
    return { kind: "connected", status: await service.status(), service }
  } catch (error) {
    service.close()
    return stopped("service_degraded", failureNotice(error))
  }
}

/**
 * Every local end of a sign-in: a running service forgets this device. With no service answering (none running, or a
 * dead one that left its endpoint file) there is nothing to tell; that is logged, never thrown.
 */
export const forgetDeviceService = async (options: {
  readonly stateDir: string
  readonly connect: () => Promise<DeviceService>
  readonly log?: (line: string) => void
  readonly platform?: NodeJS.Platform
  readonly ownerRuns?: () => boolean
}): Promise<"forgotten" | "not_running"> => {
  const platform = options.platform ?? process.platform
  const ownerRunsFn = options.ownerRuns ?? (() => deviceServiceOwnerRuns(options.stateDir, platform))
  const endpointExists = existsSync(deviceServiceEndpointPath(options.stateDir))

  // If no endpoint file exists, check if there's anything to clear
  if (!endpointExists) {
    if (existsSync(join(options.stateDir, DEVICE_IDENTITY_FILE))) {
      try {
        rmSync(join(options.stateDir, DEVICE_IDENTITY_FILE), { force: true })
        options.log?.("OmO device service: it was not running during logout; cleared the local device identity")
      } catch {
        // Ignore filesystem errors to maintain non-throwing contract
      }
    }
    return "not_running"
  }

  // Endpoint exists - check if we can connect
  const service = await connectOrNotRunning(options.connect, options.log)
  if (service === "not_running") {
    // Endpoint exists but service is not running (dead endpoint or stopped service)
    // Check if the service daemon process is actually alive via owner.info
    if (ownerRunsFn()) {
      // Service appears to be running (PID in owner.info is alive and matches service binary)
      // This is an edge case where we can't safely delete state
      options.log?.("OmO device service: it is not running but another process may be using the state; try again later")
      return "not_running"
    }
    // Safe to clear - owner is not running (service is truly stopped/crashed)
    try {
      rmSync(join(options.stateDir, DEVICE_IDENTITY_FILE), { force: true })
    } catch {
      // Ignore filesystem errors to maintain non-throwing contract
    }
    return "not_running"
  }

  try {
    await service.forget()
  } finally {
    service.close()
  }
  return "forgotten"
}

