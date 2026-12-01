import type { DeviceKeyring } from "../keyring-port"
import { createRejectionCounter } from "../crypto/rejection.ts"
import { loadTrustAnchor } from "../crypto/trust-pin.ts"
import { openAccountChain } from "./account-chain.ts"
import type { OwnState } from "./device-row-sync"
import { syncPinFiles } from "./device-switch.ts"
import type { AccountHttp } from "./http"

// What this device can prove about the account's memory sync membership (#15647, #15907): the members of the chain
// walked from its own trust pin, and its own pin and switch. `omo sync status` / sync.status and the desktop's devices
// RPC feed both into device-row-sync.ts's rowSync; the walk ships only where the account chain already does.

/** What the walk reads: this device's pin directory, keyring and account chain. */
export interface MembershipInput {
  readonly account: string
  readonly pinDir: string
  readonly keyring: DeviceKeyring
  readonly chain: AccountHttp
}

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
