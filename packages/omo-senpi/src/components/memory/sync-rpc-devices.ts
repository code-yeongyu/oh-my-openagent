import { type OwnState, rowSync } from "@oh-my-opencode/memory-core/sync-device-row"

import type { SyncDevice } from "./sync-rpc-contract"

// The desktop's devices RPC answers each device's sync as this device can prove it (#15907): the service's `syncing`
// is only the device's switch. The chain walk that proves membership runs in the memory-sync sidecar
// (SyncRpcRuntime.deviceSync), which already carries the account chain; this file only decides rows.

/** This device's own pin and switch, and the members of its verified chain; either may be unknown. */
export interface DeviceSyncRead {
  readonly own: OwnState
  readonly members: ReadonlySet<string> | null
}

/** Each listed row with its proven `sync`; `syncing` is true only for a member with its switch on. */
export const withProvenSync = (rows: readonly Omit<SyncDevice, "sync">[], read: DeviceSyncRead): SyncDevice[] =>
  rows.map((row) => {
    const sync = rowSync(row, read.own, read.members)
    return { ...row, sync, syncing: sync === "syncing" }
  })
