import { setTimeout } from "node:timers/promises"
import { syncRequestHeaders } from "@oh-my-opencode/memory-core/sync-capabilities"
import { generateDeviceKeys } from "./device-keys"
import {
  ApiRefusal,
  type ChooseDevice,
  deviceCodeSchema,
  deviceTokenGrantSchema,
  jsonRequest,
  type MachineDevice,
  parseReply,
  type Platform,
  SignInError,
} from "./protocol"
import type { Session } from "./session"

export type DisplayCode = {
  readonly verificationUri: string
  readonly userCode: string
  readonly matchingCode: string
  /** When the code stops working (ISO 8601), as the service minted it. */
  readonly expiresAt: string
}

/** Why a device sign-in stopped: callers branch on the code, never on the message. */
export type DeviceSignInRefusalCode =
  "approval_denied" | "approval_expired" | "device_limit" | "replace_unsupported" | "replace_mismatch"

export class DeviceSignInRefused extends SignInError {
  constructor(
    readonly code: DeviceSignInRefusalCode,
    message: string,
  ) {
    super(message)
  }
}
/** A device code as the service mints it (`POST /v1/device/code`). */
export type MintedDeviceCode = ReturnType<typeof deviceCodeSchema.parse>

export type DeviceLoginOptions = {
  readonly name: string
  readonly platform: Platform
  readonly show: (code: DisplayCode) => void
  readonly chooseDevice: ChooseDevice
  /**
   * #14032: asked once when the service answers `machine_exists`, with the earlier device it names. True starts a new
   * device code that asks the service to replace that device; false (or no callback) keeps the refusal.
   */
  readonly replaceDevice?: (existing: MachineDevice) => Promise<boolean>
  /** A replacement already agreed on another route (the browser sign-in's `machine_exists`): start with it. */
  readonly replacing?: MachineDevice
  /**
   * A repair of a device-service-held sign-in must keep that exact identity. A grant for another
   * device is rejected before it is written and the newly granted device is unlinked.
   */
  readonly expectedDeviceId?: string
  /** This machine's hardware digest (#6503), sent only when the service advertises machine identity. */
  readonly machineDigest?: string
  /**
   * dori-web#3868: a device code the caller already minted with its own token, so the account service records the
   * caller's device as the code's starter. This sign-in only polls it: it mints none, and a `machine_exists` refusal is
   * returned to the caller rather than answered with a new (anonymous) code. The caller's token never reaches here.
   */
  readonly minted?: MintedDeviceCode
  readonly now?: () => number
  readonly sleep?: (ms: number) => Promise<void>
}

/** What a finished device sign-in reports: the earlier device the service signed out when this one replaced it. */
export type DeviceLoginResult = { readonly replacedDeviceId?: string }

const REPLACE_UNSUPPORTED =
  "This OmO service can't replace a computer's earlier device yet. Remove that device on the Devices page of your OmO account, then run omo login again."
const REPLACE_MISMATCH =
  "The device chosen on the approval page is not this computer's earlier device, so nothing was replaced or saved. Run omo login again to start over, and choose this computer's device when replacing."

export async function loginDevice(session: Session, options: DeviceLoginOptions): Promise<DeviceLoginResult> {
  await session.ready()
  const keys = generateDeviceKeys()
  if (options.minted !== undefined) return authorizeDevice(session, options, keys)
  if (options.replacing !== undefined) return replaceEarlierDevice(session, options, keys, options.replacing)
  try {
    return await authorizeDevice(session, options, keys)
  } catch (error) {
    // #6503: this machine already has its device. Never retried as is, never a reason to remove or inherit that device
    // here: only the service replaces it, after the person approves the replacement on its page (#14032).
    if (!(error instanceof ApiRefusal) || error.code !== "machine_exists") throw error
    if (options.replaceDevice === undefined || !(await options.replaceDevice(error.machineDevice))) throw error
    return replaceEarlierDevice(session, options, keys, error.machineDevice)
  }
}

async function replaceEarlierDevice(
  session: Session,
  options: DeviceLoginOptions,
  keys: ReturnType<typeof generateDeviceKeys>,
  existing: MachineDevice,
): Promise<DeviceLoginResult> {
  try {
    return await authorizeDevice(session, options, keys, {
      ...(existing.deviceId === undefined ? {} : { deviceId: existing.deviceId }),
    })
  } catch (error) {
    // An older service ignores `replace` and refuses the same way again.
    if (error instanceof ApiRefusal && error.code === "machine_exists")
      throw new DeviceSignInRefused("replace_unsupported", REPLACE_UNSUPPORTED)
    throw error
  }
}

/**
 * #14190: the service links the device when it grants the token, before anything is stored here. A grant this computer
 * cannot store would otherwise leave a device nobody can use, and the next sign-in would meet `machine_exists`.
 */
async function saveOrUnlink(session: Session, credentials: Parameters<Session["save"]>[0]): Promise<void> {
  try {
    await session.save(credentials)
  } catch (error) {
    const reason = error instanceof Error ? error.message : String(error)
    const unlinked = await session
      .request(`/v1/devices/${encodeURIComponent(credentials.device.id)}`, {
        method: "DELETE",
        headers: syncRequestHeaders(credentials.accessToken),
      })
      .then(
        () => true,
        () => false,
      )
    throw new SignInError(
      unlinked
        ? `The sign-in could not be stored on this computer (${reason}). The new device was unlinked, so nothing is left linked; fix the credential store and run omo login again.`
        : `The sign-in could not be stored on this computer (${reason}), and unlinking the new device "${credentials.device.name}" failed. Remove it on the Devices page of your OmO account, then run omo login again.`,
    )
  }
}

async function saveExpectedOrUnlink(
  session: Session,
  credentials: Parameters<Session["save"]>[0],
  expectedDeviceId: string | undefined,
): Promise<void> {
  if (expectedDeviceId !== undefined && credentials.device.id !== expectedDeviceId) {
    await session
      .request(`/v1/devices/${encodeURIComponent(credentials.device.id)}`, {
        method: "DELETE",
        headers: syncRequestHeaders(credentials.accessToken),
      })
      .catch(() => undefined)
    throw new SignInError(
      `The sign-in returned device ${credentials.device.id}, but this computer must keep its existing device ${expectedDeviceId}. Nothing was saved.`,
    )
  }
  await saveOrUnlink(session, credentials)
}

async function authorizeDevice(
  session: Session,
  options: DeviceLoginOptions,
  keys: ReturnType<typeof generateDeviceKeys>,
  replace?: { readonly deviceId?: string },
): Promise<DeviceLoginResult> {
  const minted =
    options.minted ??
    parseReply(
      deviceCodeSchema,
      await session.request(
        "/v1/device/code",
        jsonRequest({
          client: { name: options.name, platform: options.platform },
          ...(replace === undefined ? {} : { replace }),
        }),
      ),
    )
  const uri = new URL(minted.verificationUri)
  if (uri.protocol !== "https:" && !(uri.protocol === "http:" && uri.hostname === "127.0.0.1" && uri.port !== "")) {
    throw new SignInError("The service returned an unsafe verification URL.")
  }
  options.show({
    verificationUri: minted.verificationUri,
    userCode: minted.userCode,
    matchingCode: minted.matchingCode,
    expiresAt: minted.expiresAt,
  })
  const now = options.now ?? Date.now
  const sleep = options.sleep ?? ((ms) => setTimeout(ms, undefined, { signal: session.signal }))
  const expiresAt = Date.parse(minted.expiresAt)
  let interval = minted.intervalSeconds * 1000
  while (now() < expiresAt) {
    await sleep(Math.min(interval, expiresAt - now()))
    session.signal?.throwIfAborted()
    if (now() >= expiresAt) break
    try {
      session.signal?.throwIfAborted()
      const { replacedDeviceId, ...grant } = parseReply(
        deviceTokenGrantSchema,
        await session.exchange(
          "/v1/device/token",
          jsonRequest({
            deviceCode: minted.deviceCode,
            ...keys.public,
            ...(options.machineDigest === undefined ? {} : { machineDigest: options.machineDigest }),
          }),
        ),
      )
      await saveExpectedOrUnlink(session, { ...grant, ...keys.private }, options.expectedDeviceId)
      return replacedDeviceId === undefined ? {} : { replacedDeviceId }
    } catch (error) {
      if (!(error instanceof ApiRefusal)) throw error
      if (error.code === "machine_exists") throw error
      if (error.status === 400 && error.code === "authorization_pending") continue
      if (error.status === 400 && error.code === "slow_down") {
        interval += 5000
        continue
      }
      if (error.status === 429) {
        interval = error.retryDelay(now(), Math.min(60_000, interval + 5000))
        continue
      }
      if (error.detail !== undefined) {
        if (await session.removeForLimit(error, options.chooseDevice)) continue
        throw new DeviceSignInRefused("device_limit", "Sign-in cancelled. No device was removed.")
      }
      if (error.replaceMismatch) throw new DeviceSignInRefused("replace_mismatch", REPLACE_MISMATCH)
      if (["access_denied", "expired_token", "invalid_grant"].includes(error.code)) {
        throw new DeviceSignInRefused(
          error.code === "access_denied" ? "approval_denied" : "approval_expired",
          "Device sign-in was denied or expired. Run omo login again for a new code.",
        )
      }
      throw error
    }
  }
  throw new DeviceSignInRefused("approval_expired", "Device sign-in expired. Run omo login again for a new code.")
}
