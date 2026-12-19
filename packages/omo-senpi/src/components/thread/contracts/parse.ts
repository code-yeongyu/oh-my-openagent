import { Value } from "typebox/value"
import type { Static, TObject } from "typebox"

import { threadToolFailure } from "../errors"
import { checkThreadMessageSize, normalizeThreadFields, receiptWindowField } from "./aliases"
import { threadToolParamSchemas } from "./params"
import { isPermissionPreset, PERMISSION_PRESETS } from "./permission-presets"
import type { ThreadDataError } from "./results"

export type ThreadParamParse<S extends TObject> = { readonly kind: "ok"; readonly value: Static<S> } | ThreadDataError

/**
 * The field a caller most likely meant by a name no thread tool takes at the top level, tried in order against the
 * fields the called tool does take: a brief passed as `message` to thread_create is its `prompt`, a message passed as
 * `prompt` or `text` to thread_send is its `message` (the owner's lost-prompt case: an unknown field was dropped silently).
 */
const MEANT: Readonly<Record<string, readonly string[]>> = {
  message: ["prompt"],
  prompt: ["message"],
  text: ["message", "prompt"],
  body: ["message", "prompt"],
  content: ["message", "prompt"],
  brief: ["prompt", "message"],
  task: ["prompt", "message"],
  instructions: ["prompt", "message"],
  target: ["thread"],
  thread_id: ["thread"],
  session: ["thread"],
  session_id: ["thread"],
  id: ["thread"],
  title: ["name"],
  mode: ["delivery"],
  level: ["reasoning"],
  thinking: ["reasoning", "level"],
  thinking_level: ["reasoning", "level"],
  directory: ["cwd"],
  folder: ["cwd"],
  key: ["idempotency_key"],
}

// Validation seam: parse a thread tool payload against its schema and return the outcome as
// data. Invalid input yields the invalid_arguments failure object here instead of throwing,
// so tool runners can hand it straight to the model. A top-level field the tool does not take is
// refused first, named, with the field the caller most likely meant: a dropped field is a lost
// instruction (thread_create's `message` was a brief that never ran).
/** A tool's own refusal: the tool names itself so an unknown field is refused with the call that works (#15073). */
export type ThreadToolRefusal = { readonly tool: string }

export function parseThreadParams<S extends TObject>(
  schema: S,
  input: unknown,
  refusal?: ThreadToolRefusal,
): ThreadParamParse<S> {
  if (typeof input === "object" && input !== null && !Array.isArray(input)) {
    const tool = TOOL_OF_SCHEMA.get(schema)
    const aliased = withAliases(tool, input as Record<string, unknown>)
    if (aliased.kind === "error") return aliased
    const fields = aliased.value
    if (tool === "thread_read" && fields.delivery_id !== undefined) {
      const conflict = receiptWindowRefusal(fields)
      if (conflict) return conflict
    }
    input = fields
    const known = Object.keys(schema.properties)
    // A key set to undefined passes nothing (a caller spreading its optional fields), so only a field with a value counts.
    const unknown = Object.entries(fields).find(([field, value]) => value !== undefined && !known.includes(field))?.[0]
    if (unknown !== undefined) {
      const meant = MEANT[unknown] ?? (refusal === undefined ? undefined : TOOL_MEANT[unknown])
      const suggestion = meant?.find((field) => known.includes(field))
      const message = `This tool takes no field "${unknown}"${suggestion === undefined ? "" : `; did you mean "${suggestion}"?`} Nothing was done.`
      if (refusal === undefined)
        return {
          kind: "error",
          error: threadToolFailure(
            "invalid_arguments",
            message,
            suggestion === undefined
              ? `Call the tool again without "${unknown}"; it takes: ${known.join(", ")}.`
              : `Call the tool again with "${suggestion}" in place of "${unknown}".`,
            { field: unknown, ...(suggestion === undefined ? {} : { suggestion }), accepted: known },
          ),
        }
      const { [unknown]: given, ...rest } = input as Record<string, unknown>
      const corrected = correctedCall(refusal.tool, suggestion === undefined ? rest : { ...rest, [suggestion]: given })
      const note = REFUSAL_NOTES[refusal.tool]?.[unknown]
      return {
        kind: "error",
        error: threadToolFailure(
          "invalid_arguments",
          message,
          (suggestion === undefined
            ? `Call the tool again without "${unknown}": ${corrected}. It takes: ${known.join(", ")}.`
            : `Call the tool again with "${suggestion}" in place of "${unknown}": ${corrected}.`) +
            (note === undefined ? "" : ` ${note}`),
          {
            field: unknown,
            ...(suggestion === undefined ? {} : { suggestion }),
            accepted: known,
            corrected_call: corrected,
          },
        ),
      }
    }
  }
  const preset = unsupportedPreset(schema, input)
  if (preset !== undefined) return { kind: "error", error: preset }
  if (typeof input === "object" && input !== null && !Array.isArray(input)) {
    const oversized = checkThreadMessageSize(TOOL_OF_SCHEMA.get(schema), input as Record<string, unknown>, (v) =>
      Value.Check(schema, v),
    )
    if (oversized !== undefined) return { kind: "error", error: oversized }
  }
  if (Value.Check(schema, input)) {
    return { kind: "ok", value: input as Static<S> }
  }
  const [first] = Value.Errors(schema, input)
  return {
    kind: "error",
    error: threadToolFailure(
      "invalid_arguments",
      `Parameter validation failed at ${first?.instancePath ?? "/"}: ${first?.message ?? "invalid value"}`,
      "Fix the flagged field and call the tool again with a valid payload.",
    ),
  }
}

/**
 * An approval mode this host does not run (#15931, FAP host table): the schema keeps the explicit list of modes, and a
 * name outside it is answered `unsupported` with the modes this host runs, not as a generic validation failure.
 */
function unsupportedPreset(schema: TObject, input: unknown): ReturnType<typeof threadToolFailure> | undefined {
  if (!("permission_preset" in schema.properties) || typeof input !== "object" || input === null) return undefined
  const asked = (input as Record<string, unknown>)["permission_preset"]
  if (typeof asked !== "string" || isPermissionPreset(asked)) return undefined
  return threadToolFailure(
    "unsupported",
    `permission_preset ${JSON.stringify(asked)} is not a mode this host runs.`,
    "Pass one of the supported modes, or leave permission_preset unset.",
    { reason: "preset_unsupported", requested: asked, supported: PERMISSION_PRESETS },
  )
}

/**
 * Names the agent-facing tools also suggest (#15073). The thread SDK facade keeps the refusals it shipped (design 4.1,
 * sdk-control-refusals.test.ts), so these and the corrected call apply only when a tool passes `refusal`.
 */
const TOOL_MEANT: Readonly<Record<string, readonly string[]>> = {
  wait: ["wait_ms"],
  timeout_ms: ["wait_ms"],
  reasoning: ["level"],
}

const TOOL_OF_SCHEMA = new Map<TObject, string>(
  Object.entries(threadToolParamSchemas).map(([tool, schema]) => [schema as TObject, tool]),
)

/** Each alias the tool declares becomes its field; an alias that disagrees with its field is refused naming both. */
function withAliases(
  tool: string | undefined,
  input: Record<string, unknown>,
): { readonly kind: "ok"; readonly value: Record<string, unknown> } | ThreadDataError {
  const parsed = normalizeThreadFields(tool, input)
  if ("value" in parsed) return { kind: "ok", value: parsed.value }
  const { alias, field } = parsed
  return refusedKeys(
    "invalid_arguments",
    `"${alias}" is another name for "${field}", and the two were given different values. Nothing was done.`,
    `Pass the value once, as "${field}".`,
    { field: alias, canonical: field },
  )
}

const WAIT_FOR_REPLY =
  "It returns once the message is delivered or queued and never waits for the reply; to wait for the answer, call thread_read with wait_ms."

/** A field a tool has no counterpart for, with the one line that names the call that does the job (#15073). */
const REFUSAL_NOTES: Readonly<Record<string, Readonly<Record<string, string>>>> = {
  thread_send: { wait: WAIT_FOR_REPLY, wait_ms: WAIT_FOR_REPLY },
  thread_handoff: { wait: WAIT_FOR_REPLY, wait_ms: WAIT_FOR_REPLY },
  thread_read: {
    mode: "thread_read always returns the newest messages (limit sets how many); thread_list shows each thread's state.",
    query:
      "thread_read does not search; read with limit and search the returned text, or find the thread with thread_list query.",
  },
}

const SHOWN_STRING_CHARS = 80

/** The call to make instead, as the agent writes it in an eval cell, with long strings cut so the refusal stays short. */
function correctedCall(tool: string | undefined, args: Record<string, unknown>): string {
  const shown = Object.fromEntries(
    Object.entries(args)
      .filter(([, value]) => value !== undefined)
      .map(([field, value]) => [
        field,
        typeof value === "string" && value.length > SHOWN_STRING_CHARS
          ? `${value.slice(0, SHOWN_STRING_CHARS)}...`
          : value,
      ]),
  )
  return `tool.${tool ?? "<tool>"}(${JSON.stringify(shown)})`
}

const refusedKeys = (...args: Parameters<typeof threadToolFailure>): ThreadDataError => ({
  kind: "error",
  error: threadToolFailure(...args),
})

/** The keys a thread list / read request takes: one list for the SDK core and the facade, so neither drifts (#16103). */
export const THREAD_LIST_KEYS = ["all_scope", "state", "children_of", "query", "limit"] as const
export const THREAD_READ_KEYS = ["thread", "max_bytes", "cursor", "limit", "from_start", "all_scope"] as const

/**
 * A script names only the keys an operation reads: a misspelt one (`allScope` for `all_scope`) is refused by name
 * instead of silently ignored (#14316).
 */
export function unknownKeys(request: unknown, known: readonly string[]): ThreadDataError | undefined {
  if (typeof request !== "object" || request === null || Array.isArray(request))
    return refusedKeys(
      "invalid_arguments",
      "The options must be an object.",
      `Pass an object with ${known.join(", ")}.`,
    )
  const unknown = Object.keys(request).filter((key) => !known.includes(key))
  if (unknown.length === 0) return undefined
  return refusedKeys(
    "invalid_arguments",
    `Unknown option${unknown.length === 1 ? "" : "s"}: ${unknown.join(", ")}.`,
    `Pass only ${known.join(", ")}.`,
    { unknown },
  )
}

/** A receipt read (delivery_id) has no messages, so a window field on it is refused rather than dropped (#15073). */
function receiptWindowRefusal(value: Record<string, unknown>): ThreadDataError | undefined {
  const field = receiptWindowField(value)
  if (field === undefined) return undefined
  return refusedKeys(
    "invalid_arguments",
    `${field} shapes a transcript read, and delivery_id reads one delivery's receipt, which has no messages. Nothing was done.`,
    `Read the receipt with thread and delivery_id only, or read the transcript without delivery_id.`,
    { field, conflicts_with: "delivery_id" },
  )
}
