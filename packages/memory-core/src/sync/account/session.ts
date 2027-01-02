// One memory space's sync session for a signed-in device: the HTTP transport plus the Verifier and
// Sealer over this device's verified view of the account chain. A device that never paired or
// recovered (no trust pin), or that the verified chain does not list as a member, gets a typed idle
// reason instead of a session, so the runner stays idle without any network write.

import { loadTrustAnchor } from "../crypto/trust-pin.ts"
import { createRejectionCounter } from "../crypto/rejection.ts"
import { createHttpTransport } from "../engine/adapters/http-transport.ts"
import type { SyncSession } from "../engine/open.ts"
import type { Transport } from "../engine/ports.ts"
import type { DeviceKeyring } from "../keyring-port.ts"
import { openAccountChain } from "./account-chain.ts"
import { createFreezeSettler } from "./freeze-settler.ts"
import { isDeviceSyncOff } from "./device-switch.ts"
import { createAccountHttp, type AccountHttp } from "./http.ts"
import { loadWriteHold } from "../recovery/write-hold.ts"
import { createRevocationView, type RevocationView } from "./revocation-view.ts"
import { createChainSealer } from "./sealer.ts"
import { createChainVerifier } from "./verifier.ts"

export type AccountSessionIdle = "no_pin" | "corrupt_pin" | "not_member" | "sync_off"

export type AccountSessionOutcome =
  { readonly ok: true; readonly session: SyncSession } | { readonly ok: false; readonly reason: AccountSessionIdle }

interface AccountSessionShared {
  readonly account: string
  /** The service's id for this device's sign-in; a turn-off is this device's (device-switch.ts). */
  readonly serviceDeviceId: string
  readonly keyring: DeviceKeyring
  /** Where this device keeps its trust pins (one per account), outside every memory repository. */
  readonly pinDir: string
  /** The memory space this session syncs (sync-design section 3), 16 bytes. */
  readonly spaceId: Uint8Array
  /** This device's CRDT peer id, carried in each batch header. */
  readonly peer?: () => string
  readonly log?: (line: string) => void
  readonly now?: () => number
  /**
   * The account's device list as a rotator reads it (rotation on revoke). The CLI shape builds it
   * from `baseUrl` and `token` when absent; without one the session has no freeze settler.
   */
  readonly revocationView?: (() => Promise<RevocationView>) | undefined
}

export type AccountSessionOptions = AccountSessionShared &
  (
    | {
        readonly baseUrl: string
        readonly token: () => string | Promise<string>
        readonly fetch?: typeof fetch
        readonly chain?: never
        readonly transport?: never
      }
    | {
        readonly chain: AccountHttp
        readonly transport: Transport
        readonly baseUrl?: never
        readonly token?: never
        readonly fetch?: never
      }
  )

export async function openAccountSession(options: AccountSessionOptions): Promise<AccountSessionOutcome> {
  if (options.spaceId.length !== 16) throw new TypeError("openAccountSession: a space id is 16 bytes")
  // A device whose sync was turned off (device-switch.ts) stays idle before the pin or the network is read.
  if (await isDeviceSyncOff(options.pinDir, options.account, options.serviceDeviceId))
    return { ok: false, reason: "sync_off" }
  const pin = await loadTrustAnchor(options.pinDir, options.account)
  if (!pin.ok) return { ok: false, reason: pin.reason }
  const http =
    options.chain ??
    createAccountHttp({
      baseUrl: options.baseUrl,
      token: options.token,
      ...(options.fetch === undefined ? {} : { fetch: options.fetch }),
    })
  const rejections = createRejectionCounter(options.log)
  const chain = await openAccountChain({
    account: options.account,
    anchor: pin.anchor,
    keyring: options.keyring,
    http,
    rejections,
    ...(options.now === undefined ? {} : { now: options.now }),
  })
  if (!chain.isMember()) return { ok: false, reason: "not_member" }
  const revocationView =
    options.revocationView ??
    (options.baseUrl === undefined
      ? undefined
      : createRevocationView({
          baseUrl: options.baseUrl,
          token: options.token,
          ...(options.fetch === undefined ? {} : { fetch: options.fetch }),
        }))
  const log = options.log
  const freeze =
    revocationView === undefined
      ? undefined
      : createFreezeSettler({
          chain,
          http,
          keyring: options.keyring,
          revocationView,
          scope: JSON.stringify([options.pinDir, options.account, options.keyring.principal().id]),
          ...(log === undefined ? {} : { onEvent: (event: string) => log(`memory sync: ${event}`) }),
        })
  return {
    ok: true,
    session: {
      ...(freeze === undefined ? {} : { freeze }),
      writeHeld: async () => (await loadWriteHold(options.pinDir, options.account)).held,
      space: Buffer.from(options.spaceId).toString("hex"),
      account: options.account,
      transport:
        options.transport ??
        createHttpTransport({
          streamScope: { pinDir: options.pinDir, account: options.account, device: options.serviceDeviceId },
          baseUrl: options.baseUrl,
          token: options.token,
          ...(options.fetch === undefined ? {} : { fetch: options.fetch }),
        }),
      verifier: createChainVerifier({ chain, spaceId: options.spaceId, rejections }),
      sealer: createChainSealer({
        chain,
        keyring: options.keyring,
        spaceId: options.spaceId,
        ...(options.peer === undefined ? {} : { peer: options.peer }),
        ...(options.now === undefined ? {} : { now: options.now }),
      }),
    },
  }
}
