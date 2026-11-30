// This device's own memory-sync switch (omo #14093). The service keeps the switch that gates the sync routes for a
// device; a mark under the pin directory is its local half, so a device that was turned off stays idle without asking
// the service, in every OmO process on this machine. Both halves change together, the service's first: a call that
// cannot reach the service changes nothing here. Neither direction touches local memory or the trust pin, so turning
// sync on again resumes where the device left off. The mark names the service device it was written for: signed in
// again as a new service device (#14150), the machine is that device, whose switch the old mark says nothing about.

import { dirname, join } from "node:path"

import { mkdir, readFile, rm, stat, writeFile } from "../../fs/resilient"
import { trustAnchorDir, trustAnchorKey } from "../device-retire.ts"
import type { SyncOperationOptions } from "../operation-authority.ts"
import { pairingOperation } from "./operation-ports.ts"
import type { PairingHttp } from "./pairing-http.ts"

/** One mark per account, beside the trust pins and named like them, outside every memory repository. */
const offMark = (pinDir: string, account: string): string => join(pinDir, "sync-off", trustAnchorKey(account))

const exists = async (path: string): Promise<boolean> => {
  try {
    await stat(path)
    return true
  } catch (error) {
    if (error instanceof Error && "code" in error && error.code === "ENOENT") return false
    throw error
  }
}

/**
 * Whether memory sync is turned off on this device for the account while it is `serviceDeviceId`. A mark an older
 * build wrote names no device; it still reads as off, as it did then.
 */
export async function isDeviceSyncOff(pinDir: string, account: string, serviceDeviceId: string): Promise<boolean> {
  let marked: string
  try {
    marked = await readFile(offMark(pinDir, account), "utf8")
  } catch (error) {
    if (error instanceof Error && "code" in error && error.code === "ENOENT") return false
    throw error
  }
  return marked === "" || marked === serviceDeviceId
}

/** The pin directory's per-account files the device switch and the sync status read and write. */
export interface SyncPinFiles {
  /** Whether this device holds the account's trust pin, so it has joined the account's memory. */
  readonly joined: (account: string) => Promise<boolean>
  readonly isOff: (account: string, serviceDeviceId: string) => Promise<boolean>
  readonly markOff: (account: string, serviceDeviceId: string) => Promise<void>
}

export const syncPinFiles = (pinDir: string): SyncPinFiles => ({
  joined: (account) => exists(trustAnchorDir(pinDir, account)),
  isOff: (account, serviceDeviceId) => isDeviceSyncOff(pinDir, account, serviceDeviceId),
  markOff: async (account, serviceDeviceId) => {
    const mark = offMark(pinDir, account)
    await mkdir(dirname(mark), { recursive: true, mode: 0o700 })
    await writeFile(mark, serviceDeviceId, { mode: 0o600 })
  },
})

export interface DeviceSwitchInput extends SyncOperationOptions {
  readonly account: string
  readonly serviceDeviceId: string
  /** Where this device keeps its trust pins (one per account); the local half of the switch lives beside them. */
  readonly pinDir: string
  readonly pairing: PairingHttp
  /** The pin directory's files; this device's own files under `pinDir` unless given. */
  readonly files?: SyncPinFiles
}

/**
 * Turns this device's switch on for a ceremony that already holds its operation-scoped ports: the service's switch,
 * then the mark an earlier disable left here.
 */
export async function turnDeviceSyncOn(
  input: Pick<DeviceSwitchInput, "account" | "serviceDeviceId" | "pinDir" | "pairing">,
): Promise<void> {
  await input.pairing.setDeviceSync(input.serviceDeviceId, true)
  await rm(offMark(input.pinDir, input.account), { force: true })
}

export type DisableOutcome =
  | { readonly kind: "off" }
  /** The service would not turn this device's sync off; `code` is its closed error code, for the log only. */
  | { readonly kind: "refused"; readonly code: string }

/**
 * Turns memory sync off on this device only. The service's switch is cleared first (with its typed confirmation),
 * then this device is marked off, so every later sync session here stays idle. Other devices keep syncing, and
 * nothing in local memory changes. It is safe to repeat: the service issues a confirmation for a device that is
 * already off and answers its switch unchanged, so a device that is already off answers `off` again.
 * A service that cannot be reached throws, and this device stays on. If the mark cannot be written after the service
 * switch was cleared, this throws too, and the device's engines are refused by the service until the next disable,
 * which converges both halves (#14150), or the next enable.
 */
export async function disableSync(input: DeviceSwitchInput): Promise<DisableOutcome> {
  const off = await pairingOperation(input.pairing, input).disableDeviceSync(input.serviceDeviceId)
  if (!off.ok) return { kind: "refused", code: off.code }
  // The service has turned the switch off, so the local half always follows: the mark only keeps this device idle,
  // which is right whoever is signed in by now.
  await (input.files ?? syncPinFiles(input.pinDir)).markOff(input.account, input.serviceDeviceId)
  return { kind: "off" }
}
