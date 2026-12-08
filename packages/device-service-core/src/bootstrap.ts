import { existsSync } from "node:fs"
import { type AccountShowResult, type AccountState, accountStateNotice, classifyAccountShow } from "./account-state.ts"
import { type DeviceService, deviceServiceEndpointPath, LocalApiError, type Status } from "./device-service.ts"
import { connectOrNotRunning } from "./hand-device-keys.ts"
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
}

const ACCOUNT_STOP: Readonly<Record<Exclude<AccountState["kind"], "signed_in">, BootstrapStopState>> = {
  signed_out: "signed_out",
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

/**
 * A service that is not running: its socket is gone (POSIX) or its loopback port refuses or never answers (Windows).
 * A handshake timeout means the endpoint accepted the connection. On POSIX that is the owner, alive but slow (for
 * example busy right after a restart), and reinstalling it would restart a working service. On Windows a stale
 * endpoint.json port may have been taken by another program, so a timeout there is a stopped service only when relayd's
 * own process no longer holds the state dir (omo#15963): installing over a running service fails on its locked program.
 */
const isServiceStopped = (error: unknown, deps: BootstrapDependencies): boolean =>
  (error instanceof Error &&
    "code" in error &&
    ["ENOENT", "ECONNREFUSED", "ECONNRESET"].includes(String(error.code))) ||
  ((deps.platform ?? process.platform) === "win32" &&
    isHandshakeTimeout(error) &&
    !(deps.ownerRuns ?? (() => deviceServiceOwnerRuns(deps.stateDir, "win32")))())

const failureNotice = (error: unknown): string =>
  error instanceof LocalApiError
    ? (error.action ??
      `The OmO device service did not answer as expected (${error.reason}). Try again; if it keeps failing, report it with /bug.`)
    : "The OmO device service could not be reached. Try again; if it keeps failing, report it with /bug."

// A running service at the pin or newer, "absent" when none runs (or an older one does, which install replaces), or the
// outcome that stops the bootstrap, such as a service that cannot prove the per-boot token.
const connectCurrent = async (deps: BootstrapDependencies): Promise<DeviceService | "absent" | BootstrapOutcome> => {
  if (!existsSync(deviceServiceEndpointPath(deps.stateDir))) return "absent"
  let service: DeviceService
  try {
    service = await deps.connect()
  } catch (first) {
    if (isServiceStopped(first, deps)) return "absent"
    // A slow owner gets one more try before the bootstrap stops as degraded.
    if (!isHandshakeTimeout(first)) return stopped("service_degraded", failureNotice(first))
    try {
      service = await deps.connect()
    } catch (error) {
      return isServiceStopped(error, deps) ? "absent" : stopped("service_degraded", failureNotice(error))
    }
  }
  if (compareVersions(service.serviceVersion, deps.pinVersion) >= 0) return service
  service.close()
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
}): Promise<"forgotten" | "not_running"> => {
  if (!existsSync(deviceServiceEndpointPath(options.stateDir))) return "not_running"
  const service = await connectOrNotRunning(options.connect, options.log)
  if (service === "not_running") return "not_running"
  try {
    await service.forget()
  } finally {
    service.close()
  }
  return "forgotten"
}
