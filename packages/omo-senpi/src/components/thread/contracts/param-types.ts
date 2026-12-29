import type { PermissionPreset } from "./permission-presets"
import type { ThreadThinkingLevel } from "./results"

// The thread tools' inputs as plain types (#15641): what each schema in ./params accepts, written out so a type-only
// reader (omo-ai's published declarations) needs no typebox. ./param-types.pins.test.ts holds each one exactly equal to
// its schema's static type, so a schema change that is not made here too fails the package typecheck.

type DeliveryMode = "auto" | "steer" | "follow_up"

export type ThreadCreateInput = {
  deadline_ms?: number
  resume?: true
  all_scope?: boolean
  thread?: string
  device?: string
  alias?: string
  name?: string
  cwd?: string
  worktree?: { branch?: string; base?: string }
  metadata?: unknown
  fork_from?: string
  skills?: string[]
  model?: string
  reasoning?: ThreadThinkingLevel
  permission_preset?: PermissionPreset
  prompt?: string
  delivery?: DeliveryMode
  idempotency_key?: string
}

export type ThreadListInput = {
  all_scope?: boolean
  state?: ("opening" | "running" | "idle" | "held" | "unknown" | "inactive" | "archived")[]
  children_of?: string
  query?: string
  limit?: number
  idempotency_key?: string
}

export type ThreadReadInput = {
  deadline_ms?: number
  thread: string
  delivery_id?: string
  cursor?: string
  max_bytes?: number
  limit?: number
  from_start?: boolean
  wait_ms?: number
  all_scope?: boolean
  idempotency_key?: string
}

export type ThreadSendInput = {
  deadline_ms?: number
  thread: string
  message: string
  delivery?: DeliveryMode
  expected_turn_id?: string
  summary?: string
  idempotency_key?: string
  collapse_key?: string
  all_scope?: boolean
}

export type ThreadInterruptInput = {
  thread: string
  turn_id?: string
  all_scope?: boolean
  idempotency_key?: string
}

export type ThreadRestartInput = {
  thread: string
  interrupt?: boolean
  all_scope?: boolean
  idempotency_key?: string
}

export type ThreadRetractInput = {
  thread: string
  turn_id: string
  all_scope?: boolean
  idempotency_key?: string
}

export type ThreadCloseInput = {
  thread?: string
  idempotency_key?: string
  all_scope?: boolean
  role?: string
  successor?: string
  mine?: boolean
  force?: boolean
  graceful?: boolean
  wait_ms?: number
}

export type ThreadHandoffInput = {
  deadline_ms?: number
  thread: string
  match?: "exact" | "fuzzy"
  message: string
  delivery?: DeliveryMode
  expected_turn_id?: string
  summary?: string
  idempotency_key?: string
  all_scope?: boolean
}

export type ThreadRenameInput = {
  thread?: string
  name?: string
  alias?: string
  move_alias?: boolean
  all_scope?: boolean
  idempotency_key?: string
}

export type ThreadSetModelInput = {
  thread: string
  model: string
  provider?: string
  reasoning?: ThreadThinkingLevel
  all_scope?: boolean
  idempotency_key?: string
}

export type ThreadSetReasoningInput = {
  thread: string
  reasoning: ThreadThinkingLevel
  scope?: "session" | "turn"
  all_scope?: boolean
  idempotency_key?: string
}

export type ThreadArchiveInput = {
  thread: string
  archived?: boolean
  all_scope?: boolean
  idempotency_key?: string
}

export type HarnessesInput = {
  account?: boolean
}

/** No input: the static type of `Type.Object({})`. */
export type DevicesInput = object

export type ThreadToolName =
  | "thread_create"
  | "thread_list"
  | "thread_read"
  | "thread_send"
  | "thread_interrupt"
  | "thread_retract"
  | "thread_restart"
  | "thread_close"
  | "thread_handoff"
  | "thread_rename"
  | "thread_set_model"
  | "thread_set_reasoning"
  | "thread_archive"
  | "harnesses"
  | "devices"
