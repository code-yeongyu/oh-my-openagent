import { createHash } from "node:crypto"

import { currentThreadCode } from "../../../../../senpi-task/src/runners/rpc-host/host-refusal"
import type { ThreadInterruptBackgroundJob, ThreadToolAnswer, ThreadToolResult } from "../contracts"
import type { ThreadErrorCode, ThreadToolFailure } from "../errors"
import { type GuidanceId, guidanceOf, provenanceOf, type RefusalId, replayRefusal } from "../refusal-texts"
import { parseThreadLinkUrl, threadLink } from "../thread-link"
import { repeatedGuidance } from "./prompt-guidance"
import type { ReceiptOperation } from "./receipts"

// What a receipt stores (design lane ruling on the receipts table, #14951): never the caller's key and never the caller's
// input text. The key is a hash over the book's own scope, so the store cannot list anyone's keys; a result is stored as
// structure whose values are core identifiers, closed values, timestamps, or typed references to an input field by name,
// filled from the ANSWERING call's own input on a repeat (its fingerprint is equal, so the value is the same).

const INPUT = "\u0000input"
const LINK = "\u0000link"
const GUIDE = "\u0000guide"
const LINK_FORMAT = /^\[(.*)\]\((omo-thread:\/\/v1\/[^)]+)\)$/s
// A shape describes only the protocol values in this variant. Unlisted strings are prose.
// Arrays use the shape of one element. A job's failure reason is not a close reason.
type Shape = { readonly [field: string]: Shape | "closed" | "id" | "jobReason" }
const hold = { kind: "closed", key: "closed", since: "id" } as const
const model = { provider: "id", id: "id" } as const
// Both job arrays carry the same required identifiers. A description is optional host prose.
const job = { id: "id", kind: "id" } as const satisfies Record<
  keyof Omit<ThreadInterruptBackgroundJob, "description">,
  "id"
>
// The first, uncertain create keeps the same worktree as the successful retry.
const worktree = { path: "id", branch: "id", base: "id", repository: "id", setup_session_left_open: "id" } as const
const row = {
  status: "closed",
  state: "closed",
  surface: "closed",
  controls: "closed",
  activity: "closed",
  verification: "closed",
  model,
  hold,
  error_code: "id",
  engine_version: "id",
  turn_id: "id",
  created_at: "id",
  updated_at: "id",
  as_of: "id",
  cwd: "id",
  machine: "id",
  liveness: { kind: "closed", activity: "closed", evidence: "closed", host: "id", reason: "closed", hold },
  waiting_on: { kind: "closed", reason: "closed", until: "id" },
  backlog: { oldest_at: "id" },
  engine_outdated: { engine_version: "id", installed_version: "id" },
} as const
const send = {
  delivery_id: "id",
  thread_id: "id",
  effective_mode: "closed",
  endpoint_kind: "closed",
  not_carried: "closed",
  outcome: { kind: "closed", reason: "closed" },
  delivery: {
    kind: "closed",
    turn_id: "id",
    reason: "closed",
    waiting_on: { kind: "closed", device: "id" },
    next_action: { resume: "closed", tool: "closed", thread: "id" },
  },
} as const
const alias = { alias_scope: "closed", alias_unavailable: "closed", local_name_unavailable: "closed" } as const
const switchState = { model, thinking_level: "closed" } as const
const success: Readonly<Record<string, Shape>> = {
  thread_archive: row,
  thread_unload: { ...row, dropped_deliveries: "id", detached_children: "id" },
  thread_create: {
    ...row,
    ...alias,
    workspace_scope: "closed",
    prompt: { ...send, error: { code: "closed" } },
    worktree,
    warnings: { code: "closed" },
    created_by: { thread: "id" },
  },
  thread_handoff: { ...row, ...send, resolved_by: "closed" },
  thread_send: { ...row, ...send },
  thread_close: { reason: "closed", dropped_deliveries: "id", graceful: { stopped_wake_sources: "id" } },
  thread_interrupt: {
    turn_id: "id",
    background: { status: "closed", stopped: job, failed: { ...job, reason: "jobReason" } },
  },
  thread_restart: {
    reason: "closed",
    engine_version: "closed",
    previous_engine_version: "closed",
    installed_version: "closed",
  },
  thread_retract: { turn_id: "id", reason: "closed", status: "closed" },
  thread_rename: alias,
  thread_set_model: { model, model_switch: "closed", in_effect: switchState, pending: switchState },
  thread_set_reasoning: { level: "closed", scope: "closed" },
  devices: { transport: "closed", devices: { state: "closed" } },
  harnesses: {
    harnesses: {
      id: "id",
      route: "closed",
      origin: "closed",
      capabilities: {
        structured_output: "closed",
        usage: "closed",
        presets: "closed",
        reasoning: "closed",
        handover: "closed",
        models: "closed",
        placement: "closed",
      },
    },
    rejected: { path: "id" },
  },
  thread_list: {},
  thread_read: {},
} satisfies Record<ReceiptOperation, Shape>
const detailsShape: Shape = {
  worktree,
  thread: "id",
  thread_id: "id",
  session_id: "id",
  sessionId: "id",
  durable_id: "id",
  delivery_id: "id",
  turn_id: "id",
  device: "id",
  root_id: "id",
  cwd: "id",
  path: "id",
}

/** The stored key: the scope's hash, so a lookup and the stored value agree and the key itself never lands on disk. */
export function storedKey(principal: string, operation: string, key: string): string {
  return createHash("sha256").update(`${principal}\u0000${operation}\u0000${key}`).digest("hex")
}

type Leaves = ReadonlyMap<string, readonly string[]>

/** Segment arrays distinguish a literal "a.b" or "[0]" from a nested field or array index. */
function inputLeaves(
  value: unknown,
  path: readonly string[] = [],
  into = new Map<string, readonly string[]>(),
): Leaves {
  if (typeof value === "string") {
    if (value !== "" && path.length > 0) into.set(value, path)
  } else if (typeof value === "object" && value !== null) {
    for (const [key, item] of Object.entries(value)) {
      if (path.length === 0 && key === "idempotency_key") continue
      inputLeaves(item, [...path, key], into)
    }
  }
  return into
}

const carriesInput = (leaves: Leaves, text: string): boolean => [...leaves.keys()].some((value) => text.includes(value))

/** A core identifier: a reference when it is a whole input field, else its literal value. */
function identifier(leaves: Leaves, value: string): unknown {
  const whole = leaves.get(value)
  return whole === undefined ? value : { [INPUT]: whole }
}

function encodeValue(value: unknown, leaves: Leaves, shape?: Shape[string]): unknown {
  if (typeof value === "string") {
    if (shape === "closed") return value
    if (shape === "id") return identifier(leaves, value)
    const whole = leaves.get(value)
    if (whole !== undefined) return { [INPUT]: whole }
    if (shape === "jobReason" && carriesInput(leaves, value)) return "unknown"
    const link = LINK_FORMAT.exec(value)
    const target = link === null ? null : parseThreadLinkUrl(link[2] ?? "")
    if (link !== null && target !== null) {
      // threadLink escaped the label; the record keeps the label as it was given, so a reference can match the input.
      const title = (link[1] ?? "").replace(/\\(.)/gs, "$1")
      const titleRef = leaves.get(title)
      return {
        [LINK]: {
          id: target.threadId,
          title: titleRef === undefined ? (carriesInput(leaves, title) ? null : title) : { [INPUT]: titleRef },
        },
      }
    }
    // Text the core built around the input cannot be stored without it, so the record leaves it out.
    return carriesInput(leaves, value) ? undefined : value
  }
  if (Array.isArray(value))
    return value.map((item) => encodeValue(item, leaves, shape)).filter((item) => item !== undefined)
  if (typeof value === "object" && value !== null) {
    const guided = guidanceOf(value)
    return Object.fromEntries(
      Object.entries(value)
        .map(([key, item]) => {
          // A guidance sentence is stored as its template and slots (identifiers), never as the sentence.
          if (guided !== undefined && key === guided.field)
            return [
              key,
              {
                [GUIDE]: {
                  id: guided.id,
                  slots: Object.fromEntries(
                    Object.entries(guided.slots).map(([name, slot]) => [name, identifier(leaves, slot)]),
                  ),
                },
              },
            ] as const
          const child = typeof shape === "object" && Object.hasOwn(shape, key) ? shape[key] : undefined
          return [key, encodeValue(item, leaves, child)] as const
        })
        .filter(([, item]) => item !== undefined),
    )
  }
  return value
}

function inputAt(value: unknown, path: string | readonly string[]): unknown {
  let node = value
  // Older receipts used dotted paths and bracketed indices.
  const parts = typeof path === "string" ? path.split(/\.|\[(\d+)\]/).filter(Boolean) : path
  for (const part of parts) {
    if (typeof part !== "string" || typeof node !== "object" || node === null || !Object.hasOwn(node, part))
      return undefined
    node = Reflect.get(node, part)
  }
  return node
}

function decodeValue(value: unknown, input: unknown): unknown {
  if (Array.isArray(value)) return value.map((item) => decodeValue(item, input))
  if (typeof value !== "object" || value === null) return value
  const record = value as Record<string, unknown>
  const path = record[INPUT]
  if (typeof path === "string" || Array.isArray(path)) return inputAt(input, path)
  const link = record[LINK] as { readonly id: unknown; readonly title: unknown } | undefined
  if (link !== undefined) {
    const title = decodeValue(link.title, input)
    return threadLink(String(decodeValue(link.id, input) ?? ""), typeof title === "string" ? title : null)
  }
  const plain: Record<string, unknown> = Object.fromEntries(
    Object.entries(record)
      .filter(([, item]) => !isGuide(item))
      .map(([key, item]) => [key, decodeValue(item, input)]),
  )
  // A guidance field is rendered again from its template, judged against the decoded record it sits in.
  return Object.fromEntries(
    Object.entries(record).flatMap(([key, item]) => {
      if (!isGuide(item)) return [[key, plain[key]]]
      const { id, slots } = item[GUIDE]
      const filled = Object.fromEntries(
        Object.entries(slots).map(([name, slot]) => [name, String(decodeValue(slot, input) ?? "")]),
      )
      const text = repeatedGuidance(id, filled, plain)
      return text === undefined ? [] : [[key, text]]
    }),
  )
}

type StoredGuide = { readonly [GUIDE]: { readonly id: GuidanceId; readonly slots: Readonly<Record<string, unknown>> } }
const isGuide = (item: unknown): item is StoredGuide => typeof item === "object" && item !== null && GUIDE in item

/**
 * The calls whose answer content is never recorded: a repeat of one that answered re-runs it (a read has no effect to
 * protect). A refusal is recorded like any call's (template, slots, identifier details) and replayed, so a repeat of a
 * read that was cancelled or refused answers that outcome instead of running again (#13426).
 */
const RERUN_ON_REPEAT: ReadonlySet<string> = new Set(["thread_list", "thread_read"])

/** Whether a repeat of `operation` whose receipt holds `record` runs the call again instead of replaying it. */
export function rerunsOnRepeat(operation: string, record: unknown): boolean {
  if (!RERUN_ON_REPEAT.has(operation)) return false
  const error =
    typeof record === "object" && record !== null && Reflect.get(record, "kind") === "error"
      ? Reflect.get(record, "error")
      : undefined
  // A structured record never holds a sentence; a receipt written before it (its refusal stored whole) re-runs as before.
  const structured = typeof error === "object" && error !== null && !("message" in error)
  return !structured
}

/** The record a receipt stores for `result`, given the call's own input. */
export function encodeResult(operation: string, result: ThreadToolAnswer, input: unknown): unknown {
  if (RERUN_ON_REPEAT.has(operation) && result.kind !== "error") return { kind: result.kind }
  const leaves = inputLeaves(input)
  if (result.kind === "error") return { kind: "error", error: encodeRefusal(result.error, leaves) }
  return encodeValue(result, leaves, { kind: "closed", thread: "id", device: "id", ...success[operation] })
}

/** A refusal as its code, the template refusal() rendered it from with each slot by reference or literal, and its details. */
function encodeRefusal(error: ThreadToolFailure, leaves: Leaves): StoredRefusal {
  const details =
    error.details === undefined
      ? undefined
      : (encodeValue(error.details, leaves, detailsShape) as Record<string, unknown>)
  const base = { code: error.code, ...(details === undefined ? {} : { details }) }
  const made = provenanceOf(error)
  if (made === undefined) return base
  const slots: Record<string, unknown> = {}
  for (const [name, value] of Object.entries(made.slots)) {
    const whole = leaves.get(value)
    if (whole !== undefined) slots[name] = { [INPUT]: whole }
    else if (carriesInput(leaves, value)) return base
    else slots[name] = value
  }
  return { ...base, template: made.id, slots }
}

type StoredRefusal = {
  readonly code: ThreadErrorCode
  readonly details?: Readonly<Record<string, unknown>>
  readonly template?: RefusalId
  readonly slots?: Readonly<Record<string, unknown>>
}

/** The answer a repeat gets from a stored record, the references filled from the repeating call's own input. */
export function decodeResult(record: unknown, input: unknown): ThreadToolResult {
  const stored = record as { readonly kind: string; readonly error?: StoredRefusal }
  if (stored.kind !== "error" || stored.error === undefined) return decodeValue(record, input) as ThreadToolResult
  const { code, details, template, slots } = stored.error
  const filled = Object.fromEntries(
    Object.entries(slots ?? {}).map(([name, value]) => [name, String(decodeValue(value, input) ?? "")]),
  )
  const decodedDetails = details === undefined ? undefined : (decodeValue(details, input) as Record<string, unknown>)
  // A receipt a build before #16510 settled may hold the retired unavailable code; it replays as the code a current call answers.
  return {
    kind: "error",
    error: replayRefusal(currentThreadCode(code), template, filled, decodedDetails),
  } as ThreadToolResult
}

/** A stored note with its references filled from the retrying call's own input, for that call's answer and recovery. */
export function decodeNote(note: string | null, input: unknown): string | null {
  if (note === null || !note.startsWith("{")) return note
  try {
    const parsed = JSON.parse(note) as { readonly message?: unknown; readonly details?: unknown }
    return parsed.details === undefined
      ? note
      : JSON.stringify({ ...parsed, details: decodeValue(parsed.details, input) })
  } catch {
    return note
  }
}

/** An uncertain call's note: its closed code and identifier details only. */
export function encodeNote(error: { readonly code: string; readonly details?: unknown }, input: unknown): string {
  const details = error.details === undefined ? undefined : encodeValue(error.details, inputLeaves(input), detailsShape)
  return JSON.stringify({ message: error.code, ...(details === undefined ? {} : { details }) })
}
