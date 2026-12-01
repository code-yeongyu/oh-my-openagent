export { createHttpTransport, SyncHttpError, type HttpTransportOptions } from "./adapters/http-transport"
export {
  type EngineStatus,
  type Failing,
  type HeldShown,
  type SyncFailure,
  type SyncFailureKind,
  SyncEngine,
} from "./engine"
export type { SyncFailureCause, SyncStage } from "./failure-cause"
export { describeKeptBack } from "./kept-back"
export { type KeptBackFile, type KeptBackRule, keptBackReason } from "./kept-back-copy"
// The sync sidecar re-exports the Loro loader so a packaged install can prove the wasm beside it loads.
export { loadLoroRuntime } from "../../crdt/loro-runtime"
export { caseFold } from "../item/casefold"
export type { RevocationView } from "../account/revocation-view"
export {
  type AccountSessionIdle,
  type AccountSessionOptions,
  type AccountSessionOutcome,
  openAccountSession,
} from "../account/session"
export { type ApproveOutcome, approveDevice } from "../account/approve"
export { type EnableMethod, type EnableOutcome, enableSync } from "../account/enable"
export { type DisableOutcome, disableSync, isDeviceSyncOff } from "../account/device-switch"
export { accountMembers, type MembershipInput, ownSyncState } from "../account/device-membership"
export { type RecoverSyncOutcome, recoverAndTurnOnSync } from "../account/recover-sync"
export { readRecoveryStatus, type RecoveryStatus } from "../recovery/membership"
export type { RecoverRefusalReason } from "../recovery/recover"
export type { RecoverBeginResult, RecoverBridgeResult, RecoverySessionBridge } from "../recovery/ports"
export { createRejectionCounter } from "../crypto/rejection"
export {
  acknowledgePhraseVoid,
  type AcknowledgeInput,
  phraseNoticeStatus,
  type PhraseNoticeStatus,
  verifiedPhraseNoticeStatus,
  type PhraseVoidNotice,
} from "../account/phrase-notice"
export { type CeremonyClock, type JoinOutcome, joinAccount } from "../account/join"
export type { AccountHttp } from "../account/http"
export type { DeviceSyncOff, PairingHttp } from "../account/pairing-http"
export type { SyncOperationAuthority, SyncOperationOptions } from "../operation-authority"
export { type DeviceSync, openDeviceSync, type OpenDeviceSyncOptions, type SyncSession } from "./open"
export type { RefusalCode, Sealer, Transport, Verifier } from "./ports"
export { deviceKeyringFromMaterial } from "../account/device-keyring"
export type {
  DesktopSyncDescriptor,
  SyncDevice,
  DesktopSyncOperation,
  DesktopSyncAccount,
} from "../account/source-types"
export type { GenesisBridge, GenesisBridgeResult } from "../genesis/bridge.ts"
export type { PhraseGate, PhraseGateRefusal, PhraseKeyBlocker, ServiceFloor } from "../genesis/phrase-gate.ts"
export { readServiceFloor } from "../genesis/phrase-gate.ts"
export { SYNC_CAPABILITIES, SYNC_CONTRACT_VERSION } from "../contract-version.ts"
export type { DeviceKeyMaterial } from "../keyring-port"
export { GitSpaceConfig, listRemotes, repoHasCommit, resolveSpace } from "../space/space"
export { loadTrustAnchor } from "../crypto/trust-pin.ts"
