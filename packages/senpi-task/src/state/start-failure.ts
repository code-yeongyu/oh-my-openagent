export const TASK_START_FAILURE_KINDS = [
  "suspended_unresumable",
  "child-prompt-failed",
  "child-turn-failed",
  "child-unresponsive",
  "session-create-failed",
  "session-teardown-failed",
  "depth-exceeded",
  "model_unavailable",
  "usage_limit",
  "tools_unavailable",
  "session_unavailable",
  "host_unavailable",
  "model_chain_exhausted",
  // omo#10487: the child ended its turn while its own async work was pending and that work never
  // settled into an answer (abandoned, or no progress within the hold's bound).
  "async_work_pending",
] as const

export type TaskStartFailureKind = (typeof TASK_START_FAILURE_KINDS)[number]

export const MODEL_START_FAILURE_REASONS = [
  "model_not_in_child_profile",
  // No longer produced: a timed-out probe admits the start since #10863. Kept so records written by
  // earlier versions (and the rollback contract) still parse.
  "catalog_probe_timed_out",
  "catalog_probe_failed",
  // The host refused the open: the model's context window misses the engine's start minimum (#10879).
  "model_context_too_small",
] as const

export const HOST_START_FAILURE_REASONS = [
  "protocol",
  "capability",
  "engine_mismatch",
  "engine_refused",
  "win32",
  "runtime",
  "host_unreachable",
  "ensure_failed",
  "ensure_timed_out",
  "shard_socket_too_long",
  "shard_alt_root_unsafe",
  "legacy_host",
  "host_incompatible",
  // The recorded host cannot hold the child's instructions and tool policy (no `session_persona`, #13057).
  "host_persona_unsupported",
  "store_index_unavailable",
  "own_host_unreachable",
  "shard_identity_missing",
  "host_busy",
  "launch_spec_insecure",
  // The host a nested child would attach to discovers extensions (omo#8975); the child runs as its own process instead.
  "profile_isolation_unmet",
] as const

export const SESSION_START_FAILURE_REASONS = [
  "open_timed_out",
  "session_path_in_use",
  "session_reservation_limit",
  "invalid_path",
  "open_failed",
  "invalid_session_context",
  "invalid_session_kind",
  "invalid_launch_profile",
  "invalid_session_id",
  "session_id_in_use",
  "host_memory_pressure",
  "host_draining",
] as const

export const TASK_START_FAILURE_REASONS = [
  ...MODEL_START_FAILURE_REASONS,
  ...HOST_START_FAILURE_REASONS,
  ...SESSION_START_FAILURE_REASONS,
] as const

export type TaskStartFailureReason = (typeof TASK_START_FAILURE_REASONS)[number]

export type TaskStartFailureRecordFields = {
  readonly failure_kind?: TaskStartFailureKind
  readonly failure_reason?: TaskStartFailureReason
}

export type TaskStartFailureTransition<RunStats> = TaskStartFailureRecordFields & {
  readonly type: "fail"
  readonly timestamp: string
  readonly error_message: string
  readonly killed?: boolean
  readonly run_stats?: RunStats
}

const taskStartFailureReasons = new Set<string>(TASK_START_FAILURE_REASONS)
const taskStartFailureKinds = new Set<string>(TASK_START_FAILURE_KINDS)

export function isTaskStartFailureKind(value: unknown): value is TaskStartFailureKind {
  return typeof value === "string" && taskStartFailureKinds.has(value)
}

export function isTaskStartFailureReason(value: unknown): value is TaskStartFailureReason {
  return typeof value === "string" && taskStartFailureReasons.has(value)
}
