import type { TObject } from "typebox"
import { THREAD_MESSAGE_MAX_BYTES } from "./constants"

/** One vocabulary for registered tools and the thread SDK. A field not present on the canonical schema has no alias. */
const address = { thread_id: "thread" } as const
const count = { tail: "limit", last: "limit", count: "limit" } as const
const thinking = { level: "reasoning", thinking: "reasoning", thinking_level: "reasoning" } as const
const deadline = { timeout: "deadline_ms" } as const
const send = { ...address, ...deadline, text: "message", mode: "delivery" } as const
const tables = {
  thread_create: { ...address, ...deadline, ...thinking, message: "prompt", title: "name", mode: "delivery" },
  thread_read: { ...address, ...deadline, ...count, lines: "limit", limit_bytes: "max_bytes", bytes: "max_bytes" },
  thread_list: { ...count, search: "query" },
  thread_send: send,
  thread_handoff: send,
  thread_set_model: { ...address, ...thinking },
  thread_set_reasoning: { ...address, ...thinking },
  thread_rename: { ...address, title: "name" },
  thread_interrupt: address,
  thread_restart: address,
  thread_close: address,
  thread_archive: address,
  thread_resume: address,
} as const
const THREAD_PARAM_ALIASES: Readonly<Record<string, Readonly<Record<string, string>>>> = tables

export function threadFieldAliases(name: string | undefined): Readonly<Record<string, string>> {
  return name && Object.hasOwn(tables, name) ? (THREAD_PARAM_ALIASES[name] ?? {}) : {}
}

/** Aliases carry JSON input (and SDK attachment bytes); compare the data, not object key order or toJSON. */
function sameValue(a: unknown, b: unknown, depth = 0): boolean {
  if (a === b) return true
  if (
    depth > 32 ||
    typeof a !== "object" ||
    !a ||
    typeof b !== "object" ||
    !b ||
    Object.getPrototypeOf(a) !== Object.getPrototypeOf(b)
  )
    return false
  if (!(
    Array.isArray(a) ||
    a instanceof Uint8Array ||
    Object.getPrototypeOf(a) === Object.prototype ||
    Object.getPrototypeOf(a) === null
  ))
    return false
  if (Array.isArray(a) && (!Array.isArray(b) || a.length !== b.length)) return false
  const keys = Object.keys(a)
  return (
    keys.length === Object.keys(b).length &&
    keys.every((k) => Object.hasOwn(b, k) && sameValue(Reflect.get(a, k), Reflect.get(b, k), depth + 1))
  )
}

export function receiptWindowField(value: Record<string, unknown>) {
  return value.delivery_id === undefined
    ? undefined
    : ["limit", "from_start", "cursor", "wait_ms", "max_bytes", "idempotency_key"].find(
        (field) => value[field] !== undefined,
      )
}

const MSG_FIELDS: Readonly<Record<string, "message" | "prompt">> = {
  thread_send: "message",
  thread_handoff: "message",
  thread_create: "prompt",
}

export function checkThreadMessageSize(
  tool: string | undefined,
  value: Record<string, unknown>,
  accepts?: (withinLimit: Record<string, unknown>) => boolean,
) {
  const field = tool ? MSG_FIELDS[tool] : undefined
  if (field === undefined) return
  const raw = value[field]
  const prompt =
    field === "prompt" && raw && typeof raw === "object" && !Array.isArray(raw) && "message" in raw ? raw : undefined
  const text = prompt ? prompt.message : raw
  if (typeof text !== "string") return
  const bytes = Buffer.byteLength(text)
  const limit = THREAD_MESSAGE_MAX_BYTES
  if (bytes <= limit) return
  // A size error takes precedence only if replacing the text alone makes the request valid.
  if (accepts && !accepts({ ...value, [field]: prompt ? { ...prompt, message: "x" } : "x" })) return
  return {
    code: "message_too_large" as const,
    message: `${field} exceeds ${limit} UTF-8 bytes (${bytes}).`,
    next_action: `Keep ${field} within ${limit} UTF-8 bytes.`,
    details: { field, bytes, limit },
  }
}

export function normalizeThreadFields(
  name: string | undefined,
  input: Record<string, unknown>,
): { value: Record<string, unknown> } | { alias: string; field: string } {
  const aliases = threadFieldAliases(name)
  let value = input
  for (const [alias, field] of Object.entries(aliases)) {
    if (!Object.hasOwn(input, alias) || input[alias] === undefined) continue
    if (value === input) value = { ...input }
    const given = value[alias]
    delete value[alias]
    if (value[field] !== undefined && !sameValue(value[field], given)) return { alias, field }
    value[field] = given
  }
  return { value }
}

/** Model-facing JSON Schema. The execution owner still receives only its canonical validated object. */
export function registeredThreadSchema(name: string, schema: TObject) {
  const aliases = Object.entries(THREAD_PARAM_ALIASES[name] ?? {}).filter(([, field]) =>
    Object.hasOwn(schema.properties, field),
  )
  const properties = {
    ...schema.properties,
    ...Object.fromEntries(aliases.map(([alias, field]) => [alias, schema.properties[field]])),
  }
  const required = (schema.required ?? []).filter((field) => !aliases.some(([, canonical]) => canonical === field))
  const allOf = (schema.required ?? [])
    .filter((field) => !required.includes(field))
    .map((field) => ({
      anyOf: [field, ...aliases.filter(([, c]) => c === field).map(([a]) => a)].map((key) => ({ required: [key] })),
    }))
  return { ...schema, properties, required, ...(allOf.length ? { allOf } : {}) }
}

type Snake<S extends string> = S extends `${infer H}${infer T}`
  ? `${H extends Lowercase<H> ? H : `_${Lowercase<H>}`}${Snake<T>}`
  : ""
type Table<K> = K extends `threads.${infer N}`
  ? `thread_${Snake<N>}` extends keyof typeof tables
    ? (typeof tables)[`thread_${Snake<N>}`]
    : {}
  : {}
type AliasKeys<A, C> = { [K in keyof A]: A[K] extends C ? K : never }[keyof A]
type RequiredCanon<I, A> = Extract<{ [K in keyof I]-?: {} extends Pick<I, K> ? never : K }[keyof I], A[keyof A]>
type RequireOne<K extends PropertyKey, V> = { [P in K]: Record<P, V> }[K]
type GroupArgs<I, A> = { [C in RequiredCanon<I, A>]: (v: RequireOne<C | AliasKeys<A, C>, I[C]>) => void }[RequiredCanon<
  I,
  A
>]
type Groups<I, A> = [RequiredCanon<I, A>] extends [never]
  ? unknown
  : GroupArgs<I, A> extends (v: infer R) => void
    ? R
    : never
type WithVocabulary<I, A> = I extends object
  ? Omit<I, Extract<keyof I, A[keyof A]>> &
      Partial<Pick<I, Extract<keyof I, A[keyof A]>>> & {
        [P in keyof A as A[P] extends keyof I ? P : never]?: I[Extract<A[P], keyof I>]
      } & Groups<I, A>
  : I
/** Public callers may spell a required field with an alias; core members receive the canonical object. */
export type ThreadPublicInput<Key, I> = keyof Table<Key> extends never ? I : WithVocabulary<I, Table<Key>>
