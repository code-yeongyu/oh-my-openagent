import { createHash } from "node:crypto"

// The scenario table is JSON, so it names bytes by a fixture reference: { "$bytes": { fixture, length, sha256 } }. The
// reference is a table encoding only, never an input form of the SDK (contract.test.ts shows the root refuses it); the
// scenario check replaces it with the fixture's Uint8Array after checking its length and digest.
const FIXTURES: Readonly<Record<string, Uint8Array>> = {
  hi: new TextEncoder().encode("hi"),
}

type Reference = { readonly fixture: string; readonly length: number; readonly sha256: string }

const isReference = (value: unknown): value is { readonly $bytes: Reference } =>
  typeof value === "object" && value !== null && Object.keys(value).length === 1 && "$bytes" in value

function decodeFixtures(value: unknown, problems: string[], at: string): unknown {
  if (isReference(value)) {
    const { fixture, length, sha256 } = value.$bytes
    const bytes = FIXTURES[fixture]
    if (bytes === undefined) {
      problems.push(`${at}: names bytes fixture ${fixture}, which bytes-fixtures.ts does not have`)
      return value
    }
    const digest = createHash("sha256").update(bytes).digest("hex")
    if (bytes.length !== length || digest !== sha256)
      problems.push(
        `${at}: fixture ${fixture} is ${bytes.length} bytes with sha256 ${digest}, not what the reference says`,
      )
    return bytes
  }
  if (Array.isArray(value)) return value.map((item) => decodeFixtures(item, problems, at))
  if (typeof value === "object" && value !== null)
    return Object.fromEntries(Object.entries(value).map(([key, item]) => [key, decodeFixtures(item, problems, at)]))
  return value
}

/** `{ "$callback": <answer> }`: a callback that answers that value each time it is called. */
export const isCallbackAnswer = (value: unknown): value is { readonly $callback: unknown } =>
  typeof value === "object" && value !== null && Object.keys(value).length === 1 && "$callback" in value

const PLACEHOLDER_TARGET = {
  name: "target",
  exec: async () => ({ exitCode: 0, stdout: "", timedOut: false }),
  spawn: async () => ({}),
}

/**
 * The input a scenario run calls with: a top-level `"$callback"` becomes a function, `{ "$callback": <answer> }` a function
 * that answers that value, and `"$target"` the scenario's own fake
 * machine, the two values only a live caller holds. Every other value, a marker nested in free data included, reaches the
 * call as the table wrote it.
 */
export function liveInput(
  input: Readonly<Record<string, unknown>>,
  live: { readonly target?: unknown } = {},
): Record<string, unknown> {
  return Object.fromEntries(
    Object.entries(input).map(([key, value]) => [
      key,
      value === "$callback"
        ? () => undefined
        : isCallbackAnswer(value)
          ? async () => value.$callback
          : value === "$target"
            ? (live.target ?? PLACEHOLDER_TARGET)
            : value,
    ]),
  )
}

const isHandle = (value: unknown): boolean =>
  typeof value === "object" && value !== null && Object.keys(value).length === 1 && "$handle" in value

/**
 * A scenario's input as an effect run passes it to the call: the callback markers become functions (a call cannot be
 * given one in JSON), and every other value, a `$handle` or `$bytes` marker included, stays as the table wrote it, so
 * the fakes record and compare the table's own values.
 */
export function runInput(value: unknown): unknown {
  if (value === "$callback") return () => undefined
  if (isCallbackAnswer(value)) return async () => value.$callback
  if (Array.isArray(value)) return value.map(runInput)
  if (typeof value === "object" && value !== null)
    return Object.fromEntries(Object.entries(value).map(([key, item]) => [key, runInput(item)]))
  return value
}

/**
 * A scenario's input as the root's boundary receives it: the ONE function the table check and the boundary test both use
 * (design lane ruling). Each table marker becomes the value it stands for, which JSON cannot carry: `$bytes` the
 * fixture's bytes, `"$callback"` a function, `{ "$callback": <answer> }` a function that answers that value, `{ "$handle": ... }`
 * a readable stream, `"$target"` a machine with the box dialect core's name, exec and spawn.
 */
export function boundaryInput(value: unknown, problems: string[], at: string): unknown {
  const marked = (item: unknown): unknown => {
    if (item === "$callback") return () => undefined
    if (isCallbackAnswer(item)) return async () => item.$callback
    if (item === "$target") return PLACEHOLDER_TARGET
    if (isHandle(item)) return new ReadableStream<Uint8Array>()
    if (isReference(item)) return decodeFixtures(item, problems, at)
    if (Array.isArray(item)) return item.map(marked)
    if (typeof item === "object" && item !== null)
      return Object.fromEntries(Object.entries(item).map(([key, inner]) => [key, marked(inner)]))
    return item
  }
  return marked(value)
}
