import type { EngineMethod, ErrorCode } from "./engine-schema.generated"

/** Which stop path currently guards input. */
export type StopPathKind = "global" | "host-relay" | "none"

/** `stopPath.*` reply and the `stopPath.changed` notification payload. */
export interface StopPathStatus {
  readonly suspended: boolean
  readonly globalLive: boolean
  readonly hostRelayLive: boolean
  readonly heartbeatFresh: boolean
  readonly stopPath: StopPathKind
  /** Why input is not allowed, when it is not (e.g. `no-global-listener`, `heartbeat-stale`). */
  readonly reason?: string | null
}

export type LogLevel = "error" | "warn" | "info" | "debug"

export type ScreenLockState = "locked" | "unlocked" | "unknown"

/** The `engine.log` notification payload. */
export interface EngineLog {
  readonly level: LogLevel
  readonly message: string
}

/** Why earlier frames, refs and beliefs about the desktop no longer hold. */
export type EpochReason = "display" | "lock" | "sleep" | "space" | "engine_restarted" | "idle_flush"

/** The `epoch.changed` notification payload. */
export interface EpochChanged {
  readonly reason: EpochReason
}

/**
 * What a host reads for an audit `action` or `code` it does not know, sent by a newer engine: the event is kept,
 * never dropped.
 */
export const UNKNOWN_AUDIT_VALUE = "unknown"
export type UnknownAuditValue = typeof UNKNOWN_AUDIT_VALUE

/** The `audit` notification payload: one per mutating request, success or failure. */
export interface AuditEvent {
  readonly action: EngineMethod | UnknownAuditValue
  readonly target: string
  /** `background` or `foreground`. */
  readonly delivery: string
  readonly frameId?: string | null
  /** `null` when the request succeeded. */
  readonly code?: ErrorCode | UnknownAuditValue | null
  readonly durationMs: number
  readonly focusRestored?: boolean | null
  readonly textLength?: number | null
  /** Fully delivered Unicode scalars, including when typing was interrupted. */
  readonly textDelivered?: number | null
  /** First 16 hex digits of the typed text's SHA-256; the text itself is never audited. */
  readonly textSha256?: string | null
  readonly keys?: readonly string[] | null
}

/** Runtime truth about what this host's backend can do right now. */
export interface DesktopCapabilities {
  readonly backend: string
  readonly displayServer?: string | null
  readonly capture: boolean
  readonly input: boolean
  readonly ax: boolean
  readonly backgroundWindowInput: boolean
  readonly cursorOverlay: boolean
  readonly deliveryModes: readonly string[]
  readonly capturePermission: string
  readonly inputPermission: string
  readonly axPermission: string
  readonly displayCount: number
  /** Whether foreground delivery restores the previous front window and cursor. */
  readonly focusGuard: boolean
  /** Live stop path: `global`, `host-relay`, or `none`. */
  readonly stopPath: string
  /** Why the stop path is not `global`, when it is not. */
  readonly stopReason?: string | null
  /** Windows mandatory integrity level of the engine process. */
  readonly integrityLevel?: string | null
  readonly screenLocked: boolean
  /** Explicit lock probe result; absent on older engines. */
  readonly screenLockState?: ScreenLockState
  /** Captures run through the legacy `screencapture` path, not the ScreenCaptureKit worker (B9). */
  readonly legacyCapture?: boolean
  /**
   * The watch of the user's own key presses and clicks behind `UserIntervened`; absent on backends without one and on
   * older engines. `"unknown"` is the host's reading of a state a newer engine sends that this host does not know.
   */
  readonly interventionWatch?: "on" | "off" | "not_started" | UnknownAuditValue | null
  /** macOS: the display is asleep, so capture and input may fail; absent on older engines. */
  readonly displayAsleep?: boolean | null
}
