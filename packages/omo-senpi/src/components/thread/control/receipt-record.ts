import { createHash } from "node:crypto"

import type { ThreadToolAnswer, ThreadToolResult } from "../contracts"
import type { ThreadErrorCode, ThreadToolFailure } from "../errors"
import { type GuidanceId, guidanceOf, provenanceOf, type RefusalId, replayRefusal } from "../refusal-texts"
import { parseThreadLinkUrl, threadLink } from "../thread-link"
import { repeatedGuidance } from "./prompt-guidance"

// What a receipt stores (design lane ruling on the receipts table, #14951): never the caller's key and never the caller's
// input text. The key is a hash over the book's own scope, so the store cannot list anyone's keys; a result is stored as
// structure whose values are core identifiers, closed values, timestamps, or typed references to an input field by name,
// filled from the ANSWERING call's own input on a repeat (its fingerprint is equal, so the value is the same).

const INPUT = "\u0000input"
const LINK = "\u0000link"
const GUIDE = "\u0000guide"
const LINK_FORMAT = /^\[(.*)\]\((omo-thread:\/\/v1\/[^)]+)\)$/s
// These fields contain protocol values, not prose. A short input must not change the shape of an answer.
const CLOSED = new Set([
  "kind",
  "reason",
  "status",
  "code",
  "state",
  "activity",
  "scope",
  "level",
  "effective_mode",
  "endpoint_kind",
  "model_switch",
  "thinking_level",
  "transport",
  "resolved_by",
  "alias_scope",
  "alias_unavailable",
  "workspace_scope",
  "local_name_unavailable",
  "verification",
  "outcome",
  "tool",
  "resume",
  "not_carried",
  "route",
  "origin",
])
const IDENTIFIERS = new Set([
  "id",
  "provider",
  "dropped_deliveries",
  "stopped_wake_sources",
  "created_at",
  "updated_at",
  "until",
  "recorded_on",
  "thread",
  "thread_id",
  "session_id",
  "sessionId",
  "durable_id",
  "delivery_id",
  "turn_id",
  "device",
  "root_id",
  "cwd",
  "path",
  "repository",
  "base",
  "branch",
])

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

function encodeValue(value: unknown, leaves: Leaves, field = ""): unknown {
  if (typeof value === "string") {
    if (CLOSED.has(field)) return value
    if (IDENTIFIERS.has(field)) return identifier(leaves, value)
    const whole = leaves.get(value)
    if (whole !== undefined) return { [INPUT]: whole }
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
    return value.map((item) => encodeValue(item, leaves, field)).filter((item) => item !== undefined)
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
          return [key, encodeValue(item, leaves, key)] as const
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
  return encodeValue(result, leaves)
}

/** A refusal as its code, the template refusal() rendered it from with each slot by reference or literal, and its details. */
function encodeRefusal(error: ThreadToolFailure, leaves: Leaves): StoredRefusal {
  const details =
    error.details === undefined ? undefined : (encodeValue(error.details, leaves) as Record<string, unknown>)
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
  return { kind: "error", error: replayRefusal(code, template, filled, decodedDetails) } as ThreadToolResult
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
  const details = error.details === undefined ? undefined : encodeValue(error.details, inputLeaves(input))
  return JSON.stringify({ message: error.code, ...(details === undefined ? {} : { details }) })
}
