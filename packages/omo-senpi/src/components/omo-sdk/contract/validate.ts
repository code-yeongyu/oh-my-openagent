import {
  checkThreadMessageSize,
  normalizeThreadFields,
  receiptWindowField,
  threadFieldAliases,
} from "../../thread/contracts/aliases"
import type { OmoFailure } from "./failure"
import { Check } from "typebox/value"

import { ROOT_CALLS } from "./calls"
import { Principal } from "./principal"
import { SESSION_RESULTS } from "./results/custody"
import type { RootCallKey } from "./root"

const isCall = (key: string): key is RootCallKey => Object.hasOwn(ROOT_CALLS, key)

/** Whether `input` is inside the input schema of the root call `key`; an unknown key accepts nothing. */
export const inputAccepts = (key: string, input: unknown): boolean => isCall(key) && Check(ROOT_CALLS[key].input, input)

/** Whether `value` is one of the five principals of the security design's section 3. */
export const isPrincipal = (value: unknown): boolean => Check(Principal, value)

/** Whether `value` is a valid answer of `call` to a session principal, where that answer differs from a person's. */
export const sessionAnswerAccepts = (call: keyof typeof SESSION_RESULTS, value: unknown): boolean =>
  Check(SESSION_RESULTS[call], value)

/**
 * Calls whose unknown top-level input keys are dropped before the schema check, as their shipped members ignore them
 * today (design lane ruling on closed schemas). Closed list: slice P1a's follow-up fills it and pins each call; whether
 * such a key should be refused instead is a later, recorded decision.
 */
const UNKNOWN_KEYS_DROPPED: readonly RootCallKey[] = []

/** The input as its schema sees it: for a call in the list, only the keys the schema names. */
async function checkedInput(key: RootCallKey, input: Record<string, unknown>): Promise<unknown> {
  if (!UNKNOWN_KEYS_DROPPED.includes(key)) return input
  const named = Object.keys((ROOT_CALLS[key].input as { readonly properties?: object }).properties ?? {})
  return Object.fromEntries(Object.entries(input).filter(([field]) => named.includes(field)))
}

/**
 * A call's input is a plain object: its prototype is Object.prototype or null. A Date, a Map, a boxed string or a class
 * instance would satisfy a schema with no required field as if it were the empty input, so the boundary refuses it, and
 * so is an object built in another realm (a vm context), whose prototype is that realm's own.
 */
const isPlainInput = (input: unknown): input is Record<string, unknown> => {
  if (typeof input !== "object" || input === null) return false
  try {
    if (Array.isArray(input)) return false
    const prototype: unknown = Object.getPrototypeOf(input)
    return prototype === Object.prototype || prototype === null
  } catch {
    return false
  }
}

/**
 * The boundary's one read of the caller's object: its own string-keyed fields, enumerable or not (the shipped
 * SignInOptions never required enumerable ones), and the plain objects and arrays inside them, each read once into a
 * copy, so neither the schema nor a member reads the caller's object again. Below the top level the same rule as at it:
 * a value where the schema asks for an object or array must be plain (or null-prototype) or an array; a non-plain value
 * is kept as it is only where the schema accepts any value or describes nothing (`inputShape`). Every read here may run
 * the caller's code (a proxy trap, a getter); a throw, a cycle or a nesting deeper than MAX_INPUT_DEPTH makes the input
 * malformed, answered with the fixed refusal and never the thrown text (review 6075306724; the security read of
 * b01f3fbdd4, N1).
 */
const ownCopy = (input: unknown, shape: InputShape): Record<string, unknown> | undefined => {
  if (!isPlainInput(input)) return undefined
  try {
    return copyFields(input, "", shape, new Set(), 0, new WeakMap())
  } catch {
    return undefined
  }
}

/** The deepest plain nesting an input may have (the call table's schemas go 6 deep); deeper input is refused. */
const MAX_INPUT_DEPTH = 32

const childPath = (path: string, key: string) => (path === "" ? key : `${path}.${key}`)
type SnapshotCopies = WeakMap<object, Map<string, unknown>>

/**
 * What the boundary needs of a call's input schema: the field paths it describes, and among them those that accept any
 * value. A path is a field name, `a.b` below it, `a[]` for an array's items and `a.*` for a pattern's keys.
 */
type InputShape = {
  readonly described: ReadonlySet<string>
  readonly anyValue: ReadonlySet<string>
  readonly cloned: ReadonlySet<string>
  readonly kept: ReadonlySet<string>
  readonly aliases: ReadonlyMap<string, string>
}

// The any-value fields whose member clones the value with structuredClone (the store's extension facade does): the
// boundary makes that clone once, so every field is read there, a value that cannot be cloned answers the fixed
// invalid_arguments, and the member receives only the clone (LEAD ruling (1), the coordinator's direction of 20:38Z).
const CLONED_AT: Partial<Record<RootCallKey, readonly string[]>> = {
  "threads.extensions.call": ["args"],
  "threads.extensions.register": ["sessionCallable[].parameters.*"],
}

// The any-value fields that are a live object kept by identity: the boundary never reads into one, because the object is
// the caller's handle on something else (devices.enroll's target is a box or a machine, whose accessors may throw by
// design), and the member drives that very object (contract/inputs/account.ts).
const KEPT_AT: Partial<Record<RootCallKey, readonly string[]>> = {
  "devices.enroll": ["target"],
  // account.adopt's credential is a stream the caller opened (security design 5.3); the member reads it once.
  "account.adopt": ["credential"],
  // install.setup.apply's plan is the value install.setup.plan answered; that core recognises it by identity.
  "install.setup.apply": ["plan"],
}

function copyFields(
  value: object,
  path: string,
  shape: InputShape,
  ancestors: Set<object>,
  depth: number,
  copies: SnapshotCopies,
): Record<string, unknown> {
  const out: Record<string, unknown> = {}
  const pattern = `${path}.*`
  for (const key of Object.getOwnPropertyNames(value)) {
    // Traverse the canonical schema path without changing the copied key used by conflict detection.
    const field = path === "" ? (shape.aliases.get(key) ?? key) : key
    const named = childPath(path, field)
    const at = shape.described.has(pattern) && !shape.described.has(named) ? pattern : named
    // Defined, never assigned, so a field named __proto__ stays a field.
    Object.defineProperty(out, key, {
      value: copyValue((value as Record<string, unknown>)[key], at, shape, ancestors, depth + 1, copies),
      enumerable: true,
      writable: true,
      configurable: true,
    })
  }
  return out
}

// A non-plain value is kept as it is where the schema accepts any value, and where the schema describes nothing (an
// unknown key, which the schema or the call refuses by name, or a shipped convention such as deviceService.status's
// first-argument signal); where the schema describes an object or array it must be plain or an array.
function copyValue(
  value: unknown,
  path: string,
  shape: InputShape,
  ancestors: Set<object>,
  depth: number,
  copies: SnapshotCopies,
): unknown {
  if (shape.kept.has(path)) return value
  if (shape.cloned.has(path)) return structuredClone(value)
  if (shape.anyValue.has(path)) return copyFree(value, path, ancestors, depth, copies)
  if (typeof value !== "object" || value === null) return value
  const captured = copies.get(value) ?? new Map<string, unknown>()
  const context = `${depth}:${path}`
  if (captured.has(context)) {
    if (ancestors.has(value) || depth > MAX_INPUT_DEPTH) throw new Error("input_shape")
    return captured.get(context)
  }
  const array = Array.isArray(value)
  if (!array && !isPlainInput(value)) {
    if (shape.described.has(path)) throw new Error("input_shape")
    return value
  }
  if (ancestors.has(value) || depth > MAX_INPUT_DEPTH) throw new Error("input_shape")
  ancestors.add(value)
  let copied: unknown
  if (array) {
    const items: unknown[] = []
    const length = (value as unknown[]).length
    for (let index = 0; index < length; index += 1)
      items.push(copyValue((value as unknown[])[index], `${path}[]`, shape, ancestors, depth + 1, copies))
    copied = items
  } else copied = copyFields(value, path, shape, ancestors, depth, copies)
  ancestors.delete(value)
  captured.set(context, copied)
  copies.set(value, captured)
  return copied
}

// Free data under a field that accepts any value (an extension's args, its tools' parameters): plain objects and arrays
// are copied all the way down, each field read once, so the member never reads the caller's object; any other value (a
// function, an AbortSignal, attachment bytes) is kept by identity, at any depth. The same cycle and depth refusal.
function copyFree(
  value: unknown,
  path: string,
  ancestors: Set<object>,
  depth: number,
  copies: SnapshotCopies,
): unknown {
  if (typeof value !== "object" || value === null) return value
  const captured = copies.get(value) ?? new Map<string, unknown>()
  const context = `${depth}:${path}`
  if (captured.has(context)) {
    if (ancestors.has(value) || depth > MAX_INPUT_DEPTH) throw new Error("input_shape")
    return captured.get(context)
  }
  const array = Array.isArray(value)
  if (!array && !isPlainInput(value)) return value
  if (ancestors.has(value) || depth > MAX_INPUT_DEPTH) throw new Error("input_shape")
  ancestors.add(value)
  let copied: unknown
  if (array) {
    const items: unknown[] = []
    const length = (value as unknown[]).length
    for (let index = 0; index < length; index += 1)
      items.push(copyFree((value as unknown[])[index], `${path}[]`, ancestors, depth + 1, copies))
    copied = items
  } else {
    const out: Record<string, unknown> = {}
    for (const key of Object.getOwnPropertyNames(value))
      Object.defineProperty(out, key, {
        value: copyFree((value as Record<string, unknown>)[key], childPath(path, key), ancestors, depth + 1, copies),
        enumerable: true,
        writable: true,
        configurable: true,
      })
    copied = out
  }
  ancestors.delete(value)
  captured.set(context, copied)
  copies.set(value, captured)
  return copied
}

// A field path of the call's input schema that accepts any value: no type, union, constant or structure of its own. The
// list is closed and generated from the schemas (pinned by nested-input.test.ts), so a new one shows up in review.
const isAnyValue = (schema: Record<string, unknown>): boolean =>
  ["type", "anyOf", "oneOf", "allOf", "const", "enum", "properties", "items", "$ref", "not"].every(
    (field) => schema[field] === undefined,
  )

function collectShape(schema: unknown, path: string, described: Set<string>, anyValue: Set<string>): void {
  if (typeof schema !== "object" || schema === null) return
  const node = schema as Record<string, unknown>
  if (path !== "") described.add(path)
  if (path !== "" && isAnyValue(node)) {
    anyValue.add(path)
    return
  }
  for (const [key, child] of Object.entries((node["properties"] ?? {}) as object))
    collectShape(child, childPath(path, key), described, anyValue)
  for (const child of Object.values((node["patternProperties"] ?? {}) as object))
    collectShape(child, `${path}.*`, described, anyValue)
  if (typeof node["additionalProperties"] === "object")
    collectShape(node["additionalProperties"], `${path}.*`, described, anyValue)
  if (node["items"] !== undefined) collectShape(node["items"], `${path}[]`, described, anyValue)
  for (const branch of [node["anyOf"], node["oneOf"], node["allOf"]])
    if (Array.isArray(branch)) for (const child of branch) collectShape(child, path, described, anyValue)
}

const shapes = new Map<RootCallKey, InputShape>()
const threadTool = (key: RootCallKey) =>
  key.startsWith("threads.") ? "thread_" + key.slice(8).replace(/[A-Z]/g, (ch) => "_" + ch.toLowerCase()) : undefined

/** The input shape of a root call, from its schema: the paths it describes and those that accept any value. */
export async function inputShape(key: RootCallKey): Promise<InputShape> {
  const known = shapes.get(key)
  if (known !== undefined) return known
  const described = new Set<string>()
  const anyValue = new Set<string>()
  collectShape(ROOT_CALLS[key].input, "", described, anyValue)
  const shape = {
    described,
    anyValue,
    cloned: new Set(CLONED_AT[key] ?? []),
    kept: new Set(KEPT_AT[key] ?? []),
    aliases: new Map(Object.entries(threadFieldAliases(threadTool(key)))),
  }
  shapes.set(key, shape)
  return shape
}

// The call table's schemas load on the first checked call, not when the root is built (design lane ruling on the
// runtime's cold import); contract/eager-tables.test.ts builds them all so a bad schema still fails in CI.
/** The copy a member receives, or undefined when the input is refused. */
export async function admitted(
  key: RootCallKey,
  input: unknown,
  conflict?: (error: OmoFailure["error"]) => void,
): Promise<Record<string, unknown> | undefined> {
  const own = ownCopy(input, await inputShape(key))
  if (own === undefined) return undefined
  // The schema reads only the copy: what it describes is copied plain data, and it reads nothing inside a value it
  // accepts as any, so no caller code runs here (the security read's M7).
  const fields = normalizeThreadFields(threadTool(key), own)
  if ("alias" in fields) {
    conflict?.({
      code: "invalid_arguments",
      message: `"${fields.alias}" conflicts with "${fields.field}".`,
      next_action: `Pass the value once, as "${fields.field}".`,
      details: { field: fields.alias, canonical: fields.field },
    })
    return undefined
  }
  const field = key === "threads.read" ? receiptWindowField(fields.value) : undefined
  if (field) {
    conflict?.({
      code: "invalid_arguments",
      message: `${field} and delivery_id cannot be combined.`,
      next_action: "Read the receipt without transcript options.",
      details: { field, conflicts_with: "delivery_id" },
    })
    return undefined
  }
  const checked = (await checkedInput(key, fields.value)) as Record<string, unknown>
  const oversized = checkThreadMessageSize(threadTool(key), checked, (v) => inputAccepts(key, v))
  if (oversized !== undefined) {
    conflict?.(oversized)
    return undefined
  }
  return inputAccepts(key, checked) ? fields.value : undefined
}

export const copiedInput = async (key: RootCallKey, input: unknown) => ownCopy(input, await inputShape(key))
