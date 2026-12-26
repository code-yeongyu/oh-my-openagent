import type { Bounds } from "../types"

// Engine replies are the trust boundary: each parser returns the facade shape, or `undefined` for a malformed
// reply, which the caller turns into `ComputerError` `Internal`.

type Fields = Record<string, unknown>

export function isRecord(value: unknown): value is Fields {
  return typeof value === "object" && value !== null && !Array.isArray(value)
}

export const isString = (value: unknown): value is string => typeof value === "string"
export const isNumber = (value: unknown): value is number => typeof value === "number" && Number.isFinite(value)
export const isBoolean = (value: unknown): value is boolean => typeof value === "boolean"
export const isAbsent = (value: unknown): value is null | undefined => value === null || value === undefined
export const isStringList = (value: unknown): value is readonly string[] =>
  Array.isArray(value) && value.every(isString)

/** No engine reply can carry this symbol, so a valid `false` is never mistaken for a malformed value. */
export const INVALID: unique symbol = Symbol("senpi-desktop-sdk.invalid")

export function optional<T>(value: unknown, guard: (value: unknown) => value is T): T | null | typeof INVALID {
  if (isAbsent(value)) return null
  return guard(value) ? value : INVALID
}

/** Parses each item; one malformed item makes the whole list malformed. */
export function parseList<T>(value: unknown, parse: (item: unknown) => T | undefined): readonly T[] | undefined {
  if (!Array.isArray(value)) return undefined
  const items: T[] = []
  for (const item of value) {
    const parsed = parse(item)
    if (parsed === undefined) return undefined
    items.push(parsed)
  }
  return items
}

export function bounds(record: Fields): Bounds | undefined {
  const { x, y, width, height } = record
  return isNumber(x) && isNumber(y) && isNumber(width) && isNumber(height) ? { x, y, width, height } : undefined
}

/** Which engine methods send input, so a failure of theirs cannot be assumed to have sent nothing. */
export type Tier = "read" | "exec"

export type Parser<T> = (value: unknown) => T | undefined
