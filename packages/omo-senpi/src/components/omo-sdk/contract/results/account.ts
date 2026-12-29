import type {
  AccountShowResult,
  BootstrapResult,
  ControlState,
  DeviceRow,
  ServiceInfo,
  ServiceStatus,
} from "../../../remote/types"
import type { AccountShown as CoreAccountShown } from "@oh-my-opencode/account-core/calls/show"
import type { BackgroundSetup } from "@oh-my-opencode/device-service-core/device-service"
import type { WhoAmI } from "../../account"
import type { DeviceServiceStatus } from "../../device-service"
import type { ListedDevice, LiveDevice } from "../../devices"
import type { GrantSpent, StepReceipt } from "../../enroll"

// What the account, devices, device service and sync calls answer as their `value`: the shipped omo SDK's and the remote
// module's own types where one exists, otherwise the record the matching `omo` verb prints today with `--json`.
export type {
  AccountShowResult,
  BootstrapResult,
  ControlState,
  DeviceRow,
  LiveDevice,
  ServiceInfo,
  ServiceStatus,
  WhoAmI,
}
export type { DeviceServiceStatus, ListedDevice }
export type { ControlSessionWakeState as WakeState } from "../../../../../../device-service-core/src/wire"
export type { TopicMessage, TopicSent } from "../../topics/core"
/** How a topic subscription ended: the last seq it delivered, the caller's next `afterSeq` (#16192). */
export type TopicSubscriptionEnded = { readonly topic: string; readonly lastSeq: number }

/** A session's devices.resolve answer (security design 4.6, revision 22): the device id only, never a row. */
export type DeviceIdentifiers = { readonly id: string }

export type SignInCheck = { readonly ready: true }

/** `omo logout`: the stored credential and device keys are gone; `revoked` is whether the service confirmed the revoke. */
export type SignedOut = { readonly signedOut: true; readonly revoked: boolean; readonly audit_unavailable?: true }

/** `audit_unavailable`: a custody record could not be written (security design 8.2); the call ran as it always has. */
export type Forgotten = { readonly forgotten: true; readonly audit_unavailable?: true }

/**
 * `omo account store status|enable|disable`: one shape per verb, what each prints today (design lane ruling,
 * 2026-11-26). Typed fields only; the path is the store's own location.
 */
export type { StoreDisabled, StoreEnabled, StoreStatus } from "@oh-my-opencode/account-core/calls/store"

/**
 * `omo account show`: the record it prints (design lane ruling of 2026-11-26 on typed results); never a token or a key.
 * A signed-in device also reports its device service's background setup when one is on record, as the verb does.
 */
export type AccountShown = CoreAccountShown & { readonly deviceServiceSetup?: BackgroundSetup }

export type Revoked = {
  readonly revoked: true
  readonly device: { readonly id: string; readonly name: string }
  /** A custody record could not be written (security design 8.2), as on account.signOut and account.forget. */
  readonly audit_unavailable?: true
}

/**
 * `devices.enroll`: the new device as the account lists it, whether it was already enrolled, and each step's receipt.
 * `device.grant` is the enrollment grant it was enrolled under and the session that spent it.
 */
export type Enrolled = {
  readonly device: {
    readonly id: string
    readonly name: string
    readonly platform?: string
    readonly grant?: GrantSpent
  }
  readonly already: boolean
  readonly api: string
  readonly steps: readonly StepReceipt[]
}

export type Enabled = { readonly enabled: boolean }

export type EndpointUnregistered = { readonly unregistered: true; readonly agentDir: string }

export type {
  OwnershipRecorded,
  OwnershipWaiting,
  PinRetired,
  SyncApprovalReady,
  SyncApproved,
  SyncDisabled,
  SyncStatusReport,
} from "../../sync-types"
