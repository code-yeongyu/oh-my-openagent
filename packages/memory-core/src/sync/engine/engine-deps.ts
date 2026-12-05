import type {
  Clock,
  FreezeSettler,
  ItemStore,
  Sealer,
  SyncLog,
  SyncRepo,
  Transport,
  Verifier,
  WriterLock,
} from "./ports"

/** Where a crash can be injected: right after each journal marker, or between an effect and its marker. */
export const INBOUND_POINTS = [
  "captured",
  "persisted",
  "downloaded",
  "verified",
  "merged",
  "staged",
  "render-intent",
  "render-key",
  "rendered",
  "git-commit",
  "committed",
  "checkpointed",
] as const
export const OUTBOUND_POINTS = ["sealed", "reserved", "uploaded", "append-landed", "appended"] as const
/** After an older build's queued oversized ops are wound back in the store, before the journal drops them. */
const REWIND_POINTS = ["rewound", "rewound-joining"] as const
export type EnginePoint =
  (typeof INBOUND_POINTS)[number] | (typeof OUTBOUND_POINTS)[number] | (typeof REWIND_POINTS)[number]
export type EngineFault = (point: EnginePoint) => void

export class CrashInjected extends Error {
  override readonly name = "CrashInjected"
  constructor(readonly point: string) {
    super(`crash injected at ${point}`)
  }
}

export interface EngineDeps {
  readonly repo: SyncRepo
  readonly store: ItemStore
  readonly transport: Transport
  readonly verifier: Verifier
  readonly sealer: Sealer
  /** The memory space (hex id) the verifier and sealer are bound to; the journal belongs to it. */
  readonly space: string
  /**
   * The per-device space this repository synced before it moved to the account default space
   * (#13720). A journal an older build wrote names no space; with this set it is that space's.
   */
  readonly legacySpace?: string
  /** The account the session is signed in to; the journal belongs to it (#14481). */
  readonly account?: string
  readonly lock: WriterLock
  readonly clock: Clock
  readonly fault?: EngineFault
  readonly log?: SyncLog
  /** Called when the failure status() shows appears, changes kind or clears. */
  readonly onStatusChange?: () => void
  /**
   * Called after every cycle the sync service refused (a 4xx other than the sign-in or the client floor), whether or
   * not the shown status changed: a refusal can repeat one already shown, so a device that another OmO process turned
   * off would otherwise keep cycling against it (#14150).
   */
  readonly onServiceRefused?: () => void
  /** The plaintext bound per pushed batch; defaults to the sealer's `limitBytes`. */
  readonly batchBytes?: number
  readonly random?: () => number
  /** Ends a service freeze (rotation on revoke); absent, a frozen push is retried as a plain stale base. */
  readonly freeze?: FreezeSettler
  /** Whether this device's writes are held (#15423: its recovery's rotation is not stored yet); read once per push half. */
  readonly writeHeld?: () => Promise<boolean>
}
