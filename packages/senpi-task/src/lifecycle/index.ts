export {
  composeHostTaskLifecycle,
  type HostTaskLifecycleComposition,
  type HostTaskLifecycleCompositionInput,
} from "./compose-host-task-lifecycle"
export { createTaskLifecycle } from "./create"
export { selectRevivalBatch } from "./revival-selection"
export type { RevivalSelection } from "./revival-selection"
export { AgentLimitReached } from "./errors"
export type { ResidentSummary } from "./errors"
export {
  createHostSessionProbe,
  DEFAULT_HOST_SESSION_RETRY_POLICY,
  isHostSessionRecord,
  NO_HOST_ENDPOINT,
} from "./host-session"
export type {
  HostSessionCloseRequest,
  HostSessionCloser,
  HostEndpointPort,
  HostSessionProbe,
  HostSessionProbePorts,
  HostSessionRetryPolicy,
} from "./host-session"
export type { HostSessionParkOptions, HostSessionParkOutcome } from "./host-session-revive"
export type { PendingRevivals } from "./revival-pending"
export {
  getLifecycleDetachedRevivalRollback,
  getLifecycleReattachPorts,
  registerLifecycleDetachedRevivalRollback,
  registerLifecycleReattachPorts,
} from "./port"
export type {
  DestroyCause,
  DetachedRevivalResult,
  DetachedRevivalRollbackResult,
  LifecycleDeps,
  LifecycleReattachPorts,
  ProcessSignaller,
  ReattachPort,
  ReattachResult,
  ResidentHandle,
  ResidencyRegistry,
  RespawnPort,
  RespawnResult,
} from "./port"
export type {
  AdmissionResult,
  CleanupResult,
  ReconcileOutcome,
  ReconcileOutcomeKind,
  ReconcileResult,
  SuspendFailure,
  SuspendInput,
  SuspendSummary,
  TaskLifecycle,
} from "./types"
