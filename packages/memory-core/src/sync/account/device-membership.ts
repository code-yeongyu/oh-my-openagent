import type { DeviceKeyring } from "../keyring-port"
import { createRejectionCounter } from "../crypto/rejection.ts"
import { loadTrustAnchor } from "../crypto/trust-pin.ts"
import { openAccountChain } from "./account-chain.ts"
import { syncPinFiles } from "./device-switch.ts"
import type { AccountHttp } from "./http"

// Whether each device an account lists really takes part in its memory sync (#15647, #15907). The service's `syncing`
// is a device's switch, on as soon as a join starts and on for a device that left; membership is what this device can
// prove itself: the members of the chain walked from its own trust pin, matched on the `syncPrincipal` the service
// lists for each device. `omo sync status` / sync.status and the desktop's devices RPC both decide rows here.

/** What the walk reads: this device's pin directory, keyring and account chain. */
export interface MembershipInput {
  readonly account: string
  readonly pinDir: string
  readonly keyring: DeviceKeyring
  readonly chain: AccountHttp
}

/** A listed device's sync: a member with its switch on, its switch off, not a member, or not provable here. */
export type RowSync = "syncing" | "off" | "not_member" | "unknown"

/** The account's member principal ids as this device's verified chain names them; null when it cannot tell. */
export type AccountMembers = (input: MembershipInput) => Promise<ReadonlySet<string> | null>

/** The chain walk `approve.ts` makes, read only. No pin, a refused walk or an unreachable chain all answer null. */
export const accountMembers: AccountMembers = async (input) => {
  try {
    const pin = await loadTrustAnchor(input.pinDir, input.account)
    if (!pin.ok) return null
    const chain = await openAccountChain({
      account: input.account,
      anchor: pin.anchor,
      keyring: input.keyring,
      http: input.chain,
      rejections: createRejectionCounter(),
    })
    const authority = chain.state().authority
    return authority === null ? null : new Set(authority.members.keys())
  } catch {
    // A failed walk proves nothing either way; its error text never reaches the report (first-party design 4.5).
    return null
  }
}

export interface ListedRow {
  readonly current: boolean
  readonly syncing?: boolean
  readonly syncPrincipal?: string | null
}

/** What this device knows of itself, from its own pin and switch files; absent when they could not be read. */
export type OwnState = { readonly joined: boolean; readonly switch: "on" | "off" } | undefined

/** This device's own pin and switch, read from its pin directory; an unreadable file answers undefined (unknown). */
export async function ownSyncState(pinDir: string, account: string, serviceDeviceId: string): Promise<OwnState> {
  const files = syncPinFiles(pinDir)
  try {
    const [joined, off] = await Promise.all([files.joined(account), files.isOff(account, serviceDeviceId)])
    return { joined, switch: off ? "off" : "on" }
  } catch {
    return undefined
  }
}

/**
 * One row's sync. This device's own row takes its local state first: a switch that is off, or no pin, is decided
 * here whatever the service says. Every row then needs the service's switch on and a principal the verified chain
 * lists as a member; an older service, a row without a principal field, or an unknown member set is `unknown`.
 */
export function rowSync(row: ListedRow, own: OwnState, members: ReadonlySet<string> | null): RowSync {
  if (row.current && own !== undefined) {
    if (own.switch === "off") return "off"
    if (!own.joined) return "not_member"
  }
  if (row.syncing === undefined) return "unknown"
  if (!row.syncing) return "off"
  if (row.syncPrincipal === null) return "not_member"
  if (row.syncPrincipal === undefined || members === null) return "unknown"
  return members.has(row.syncPrincipal) ? "syncing" : "not_member"
}
