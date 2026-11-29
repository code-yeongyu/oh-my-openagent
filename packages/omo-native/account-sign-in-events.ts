import { DeviceSignInRefused } from "../omo-opencode/src/cli/service-auth/device-flow"
import { CredentialStoreError, KeychainLockedError } from "../omo-opencode/src/cli/service-auth/keystore"
import { AccountsUnreachable } from "../omo-opencode/src/cli/service-auth/login-prelude"
import {
  MachineAlreadySignedIn,
  MachineCredentialUnreadable,
} from "../omo-opencode/src/cli/service-auth/machine-device"
import { ApiRefusal, type ListedDevice, RequestFailure } from "../omo-opencode/src/cli/service-auth/protocol"

// The events `omo account sign-in` prints, one JSON object per line, and its refusals in its own words: a service or
// store message can carry a credential, so none is passed on.

export type DeviceServiceOutcome = "on" | "kept_off" | "not_on" | "background"

export type SignInRefusalCode =
  | "already_signed_in"
  | "approval_expired"
  | "approval_denied"
  | "device_limit"
  | "machine_exists"
  | "accounts_unreachable"
  | "credential_store_locked"
  | "credential_store_unavailable"
  | "invite_refused"
  | "invite_keys_missing"
  | "invites_unavailable"
  | "clock_skew"
  | "internal_error"

/** How a sign-in can start: `code` waits for a person's approval, `invite` redeems a device invite (#14368). */
export const SIGN_IN_ROUTES = ["code", "invite"] as const

export type SignInEvent =
  | { readonly event: "ready"; readonly via: readonly (typeof SIGN_IN_ROUTES)[number][] }
  | {
      readonly event: "code"
      readonly verificationUri: string
      readonly userCode: string
      readonly matchingCode: string
      readonly expiresAt: string
    }
  | { readonly event: "invite_keys"; readonly signingKey: string; readonly platform: string; readonly name: string }
  | {
      readonly event: "signed_in"
      readonly api: string
      readonly device: { readonly id: string; readonly name: string }
      readonly replacedDeviceId?: string
      readonly deviceService: DeviceServiceOutcome
    }
  | {
      readonly event: "refused"
      readonly code: SignInRefusalCode
      readonly message: string
      readonly next_action: string
      readonly details?: Readonly<Record<string, unknown>>
    }

export type Refusal = Extract<SignInEvent, { event: "refused" }>

export const refusal = (
  code: SignInRefusalCode,
  message: string,
  next_action: string,
  details?: Readonly<Record<string, unknown>>,
): Refusal => ({ event: "refused", code, message, next_action, ...(details === undefined ? {} : { details }) })

const view = (devices: readonly ListedDevice[]) => devices.map((device) => ({ id: device.id, name: device.name }))

/** The refusals every route shares: this machine's state, its credential store and the service being reachable. */
export function preconditionRefusal(error: unknown): Refusal | undefined {
  if (error instanceof MachineAlreadySignedIn)
    return refusal("already_signed_in", "this machine already has an OmO sign-in", "use the existing sign-in")
  if (error instanceof KeychainLockedError)
    return refusal("credential_store_locked", "the credential store is locked", "unlock it, then sign in again")
  if (error instanceof MachineCredentialUnreadable || error instanceof CredentialStoreError)
    return refusal(
      "credential_store_unavailable",
      "the credential store could not be read or written",
      "make the system keychain available, then sign in again",
    )
  if (error instanceof AccountsUnreachable || error instanceof RequestFailure)
    return refusal("accounts_unreachable", "OmO accounts could not be reached", "check the connection, then retry")
  if (error instanceof ApiRefusal && (error.status === 429 || error.status >= 500))
    return refusal("accounts_unreachable", "OmO accounts are not answering", "retry in a few minutes", {
      status: error.status,
    })
  return undefined
}

export const internalRefusal = (error: unknown): Refusal =>
  refusal("internal_error", "the sign-in failed", "retry; report it if it repeats", {
    name: error instanceof Error ? error.name : typeof error,
  })

export function refusalOf(error: unknown, limitDevices: readonly ListedDevice[] | undefined): Refusal {
  const shared = preconditionRefusal(error)
  if (shared !== undefined) return shared
  if (error instanceof DeviceSignInRefused) {
    switch (error.code) {
      case "approval_denied":
        return refusal("approval_denied", "the sign-in was denied", "start a new sign-in if that was a mistake")
      case "approval_expired":
        return refusal("approval_expired", "the code expired before it was approved", "start a new sign-in")
      case "device_limit":
        return refusal(
          "device_limit",
          "the account has reached its device limit",
          "remove a device the account no longer uses, then sign in again",
          { devices: view(limitDevices ?? []) },
        )
      case "replace_unsupported":
      case "replace_mismatch":
        return refusal(
          "machine_exists",
          "this machine's earlier device was not replaced",
          "start a new sign-in and approve replacing this machine's earlier device",
          { reason: error.code },
        )
    }
  }
  if (error instanceof ApiRefusal && error.code === "machine_exists")
    return refusal(
      "machine_exists",
      "this machine already has a device on the account",
      "sign in again with replace, or remove that device first",
      {
        ...(error.machineDevice.deviceId === undefined ? {} : { deviceId: error.machineDevice.deviceId }),
        ...(error.machineDevice.deviceName === undefined ? {} : { deviceName: error.machineDevice.deviceName }),
      },
    )
  return internalRefusal(error)
}
