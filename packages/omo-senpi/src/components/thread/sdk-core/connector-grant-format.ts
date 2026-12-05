import { isPermissionPreset, type PermissionPreset } from "../contracts/permission-presets"

const SCOPES = ["threads.create", "threads.send", "threads.read", "threads.close"] as const
export type ConnectorScope = (typeof SCOPES)[number]
export const connectorScope = (value: unknown): value is ConnectorScope => SCOPES.some((scope) => scope === value)
export const connectorPreset = (value: unknown): value is PermissionPreset =>
  typeof value === "string" && isPermissionPreset(value)
export const identifier = (value: unknown): value is string =>
  typeof value === "string" &&
  value.length <= 512 &&
  value.trim() !== "" &&
  value.isWellFormed() &&
  !/[\u0000-\u001f\u007f]/u.test(value)
export const harnessId = (value: unknown): value is string =>
  typeof value === "string" && /^[a-z][a-z0-9-]{1,31}$/.test(value)
export const unsignedInteger = (value: unknown): value is number =>
  typeof value === "number" && Number.isSafeInteger(value) && value >= 0

export function uniqueList<T>(value: unknown, accepts: (item: unknown) => item is T): value is T[] {
  return Array.isArray(value) && value.length <= 64 && value.every(accepts) && new Set(value).size === value.length
}

export function exactFields(value: unknown, fields: readonly string[]): value is Record<string, unknown> {
  return (
    typeof value === "object" &&
    value !== null &&
    !Array.isArray(value) &&
    Object.keys(value).length === fields.length &&
    fields.every((key) => Object.hasOwn(value, key))
  )
}

export function base64url(text: string): Buffer | undefined {
  const bytes = Buffer.from(text, "base64url")
  return bytes.length > 0 && bytes.toString("base64url") === text ? bytes : undefined
}

/** Both wire profiles have only unsigned integer numbers. Keep ordinary JSON whitespace and member ordering. */
export function connectorJson(bytes: Uint8Array): unknown {
  const text = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(bytes)
  let members = 0
  const value: unknown = JSON.parse(text, (_key, item: unknown) => {
    if (item !== null && typeof item === "object" && !Array.isArray(item)) members += Object.keys(item).length
    return item
  })
  // JSON.parse collapses duplicates (including differently escaped spellings). In valid JSON every colon outside
  // a string denotes one member; losing even a nested member makes the two counts differ.
  for (const [token] of text.matchAll(/"(?:[^"\\]|\\.)*"|:|-?\d+(?:\.\d+)?(?:[eE][+-]?\d+)?/g)) {
    if (token === ":") members--
    else if (token[0] !== '"' && (!unsignedInteger(Number(token)) || String(Number(token)) !== token)) return undefined
  }
  return members === 0 ? value : undefined
}
