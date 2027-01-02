import type { DeviceKeyring } from "../keyring-port"
import type { Transport } from "../engine/ports"
import type { AccountHttp } from "./http"
import type { PairingHttp } from "./pairing-http"
import type { SyncOperationAuthority } from "../operation-authority"
import type { GenesisBridge } from "../genesis/bridge.ts"
import type { RevocationView } from "./revocation-view.ts"
import type { RecoverySessionBridge } from "../recovery/ports.ts"
import type { SyncKeyOperations } from "./key-operations.ts"
export type { SyncOperationAuthority } from "../operation-authority"

/** Public selected-account identity. Credentials and private key material have no fields here. */
export interface DesktopSyncDescriptor {
  readonly genesis: "supported" | "unsupported"
  /** Whether this process owns a protected recovery-phrase surface; the only phrase flag the engine trusts. */
  readonly phraseGenesis?: "supported" | "unsupported"
  /** Whether this process serves recovery on a fresh device through its protected window (D12); absent means no. */
  readonly phraseRecover?: "supported" | "unsupported"
  /**
   * `enforced`: desktop main opens its recovery window only for a ceremony the person started in the app (a one-shot
   * in-app intent). A desktop that advertises `phraseRecover` without it predates that guard; absent means not guarded.
   */
  readonly ceremonyIntent?: "enforced"
  /** Whether this process serves the key operations of the signed device list; absent means no. */
  readonly deviceListKeys?: "supported"
  readonly rpId: string | null
  readonly userName: string | null
  readonly serviceOrigin: string
  readonly accountId: string
  readonly serviceDeviceId: string
  readonly syncPrincipalId: string
  readonly publicKeys: { readonly signing: string; readonly sealing: string }
  readonly generation: string
  /** The issuing main incarnation for a desktop account; the CLI reports "cli". */
  readonly incarnation: string
}

export interface SyncDevice {
  readonly id: string
  readonly name: string
  readonly kind: "desktop" | "cli"
  readonly platform: "macos" | "linux" | "windows"
  readonly createdAt: string
  readonly lastSeenAt: string
  readonly approximateLocation?: string
  readonly current: boolean
  readonly syncing: boolean
  readonly revokedAt: string | null
  readonly syncPrincipal: string | null
}

export interface DesktopSyncOperation {
  readonly keyring: DeviceKeyring
  readonly chain: AccountHttp
  readonly pairing: PairingHttp
  /** Bound to this operation's main-issued handle; absent for the CLI source, never on background ports. */
  readonly genesis?: GenesisBridge
  /**
   * The recovery bridge bound to this operation's main-issued handle (D12); absent where the descriptor does not
   * advertise `phraseRecover`. `report` receives the closed code of a reply that did not decode, never the reply.
   */
  readonly recovery?: (report: (code: "bridge_result_invalid") => void) => RecoverySessionBridge
  /** The device-list key operations, bound to this operation's handle; absent where the descriptor does not advertise them. */
  readonly keys?: SyncKeyOperations
  devices(): Promise<readonly SyncDevice[]>
  close(): Promise<void>
}

export interface DesktopSyncAccount extends Omit<DesktopSyncOperation, "close" | "genesis" | "recovery" | "keys"> {
  readonly kind: "desktop"
  readonly descriptor: DesktopSyncDescriptor
  readonly signal: AbortSignal
  readonly transport: Transport
  isCurrent(): Promise<boolean>
  /** The device list as a rotator reads it (rotation on revoke): the raw reply, parsed leniently. */
  readonly revocationView?: () => Promise<RevocationView>
  boundary<T>(dispatch: () => T): Promise<T>
  forOperation(authority: SyncOperationAuthority): Promise<DesktopSyncOperation>
}
