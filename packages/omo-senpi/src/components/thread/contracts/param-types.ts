import type { PermissionPreset } from "./permission-presets"
import type { ThreadThinkingLevel } from "./results"

// The thread tools' inputs as plain types (#15641): what each schema in ./params accepts, written out so a type-only
// reader (omo-ai's published declarations) needs no typebox. ./param-types.pins.test.ts holds each one exactly equal to
// its schema's static type, so a schema change that is not made here too fails the package typecheck.

type DeliveryMode = "auto" | "steer" | "follow_up"

export type ThreadCreateInput = {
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
  json_schema?: { [key: string]: unknown }
  prompt?: string
  delivery?: DeliveryMode
  idempotency_key?: string
}

export type ThreadListInput = {
  all_scope?: boolean
  state?: ("opening" | "running" | "idle" | "held" | "unknown" | "inactive" | "archived" | "retired")[]
  children_of?: string
  idempotency_key?: string
}

export type ThreadReadInput = {
  thread: string
  delivery_id?: string
  cursor?: string
  after?: string
  max_bytes?: number
  wait_ms?: number
  all_scope?: boolean
  idempotency_key?: string
}

export type ThreadSendInput = {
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
  all_scope?: boolean
  idempotency_key?: string
}

export type ThreadSetModelInput = {
  thread: string
  model: string
  provider?: string
  all_scope?: boolean
  idempotency_key?: string
}

export type ThreadSetReasoningInput = {
  thread: string
  level: ThreadThinkingLevel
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

export type ThreadUnloadInput = {
  thread: string
  interrupt?: boolean
  force?: boolean
  clear_queue?: boolean
  children?: "refuse" | "detach"
  all_scope?: boolean
  idempotency_key?: string
}

export type HarnessesInput = {
  account?: boolean
}

/** No input: the static type of `Type.Object({})`. */
export type DevicesInput = object

export type ModelsInput = {
  harness: string
  refresh?: boolean
}

export type ThreadToolName =
  | "thread_create"
  | "thread_list"
  | "thread_read"
  | "thread_send"
  | "thread_interrupt"
  | "thread_retract"
  | "thread_close"
  | "thread_handoff"
  | "thread_rename"
  | "thread_set_model"
  | "thread_set_reasoning"
  | "thread_archive"
  | "harnesses"
  | "devices"
  | "models"
