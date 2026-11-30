import {
  accountMembers,
  type MembershipInput,
  type OwnState,
  ownSyncState,
  rowSync,
} from "@oh-my-opencode/memory-core/sync-account-ports"

import type { SyncDevice } from "./sync-rpc-contract"

// The desktop's devices RPC answers each device's sync as this device can prove it (#15907): the service's `syncing`
// is only the device's switch, so membership comes from the same verified chain walk `omo sync status` uses.

/** This device's own pin and switch, and the members of its verified chain; either may be unknown. */
export interface DeviceSyncRead {
  readonly own: OwnState
  readonly members: ReadonlySet<string> | null
}

export type DeviceSyncReader = (
  input: MembershipInput & { readonly serviceDeviceId: string },
) => Promise<DeviceSyncRead>

export const readDeviceSync: DeviceSyncReader = async (input) => {
  const [own, members] = await Promise.all([
    ownSyncState(input.pinDir, input.account, input.serviceDeviceId),
    accountMembers(input),
  ])
  return { own, members }
}

/** Each listed row with its proven `sync`; `syncing` is true only for a member with its switch on. */
export const withProvenSync = (rows: readonly Omit<SyncDevice, "sync">[], read: DeviceSyncRead): SyncDevice[] =>
  rows.map((row) => {
    const sync = rowSync(row, read.own, read.members)
    return { ...row, sync, syncing: sync === "syncing" }
  })
