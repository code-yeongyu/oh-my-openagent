// Helpers the file- and SQLite-backed sources share, with the original finder's semantics.
import { join } from "node:path"
import { existing, glob } from "../fsx.ts"
import { asList, asMap, asText, type Json, type JsonMap, parseJson } from "../json.ts"
import { contentText } from "../transcript.ts"

/** Default roots, then each extra root and the named children under it, keeping those that exist. */
export function sourceRoots(
  defaults: readonly (string | undefined)[],
  extraRoots: readonly string[],
  children: readonly string[],
): readonly string[] {
  const candidates: (string | undefined)[] = [...defaults]
  for (const root of extraRoots) {
    candidates.push(root)
    for (const child of children) candidates.push(join(root, child))
  }
  return existing(candidates)
}

/** Text of a message `content`: parts, a JSON-encoded list of parts, or a plain string. */
export function contentOf(value: Json | undefined): string {
  const parsed = typeof value === "string" ? parseJson(value) : value
  return contentText(parsed) || (typeof value === "string" ? value : "")
}

export function messageEdges(
  messages: readonly JsonMap[],
  roleKeys: readonly string[] = ["user"],
): { first: string; last: string } {
  let first = ""
  let last = ""
  for (const message of messages) {
    const role = asText(message["role"])
    const kind = asText(message["type"])
    if (!(role !== undefined && roleKeys.includes(role)) && !(kind !== undefined && roleKeys.includes(kind))) continue
    const prompt = contentOf(message["content"])
    if (!prompt) continue
    first = first || prompt
    last = prompt
  }
  return { first, last }
}

export function withoutSystemReminders(value: Json | undefined): string {
  const items = asList(value)
  if (items === undefined) return contentOf(value)
  const parts: string[] = []
  for (const item of items) {
    const map = asMap(item)
    if (map === undefined) continue
    const text = asText(map["text"]) || asText(map["content"]) || ""
    if (text.startsWith("<system-reminder>")) continue
    parts.push(text)
  }
  return parts.filter((part) => part !== "").join("\n")
}

export function numericFields(value: JsonMap | undefined): JsonMap {
  const result: { [key: string]: Json } = {}
  for (const [key, amount] of Object.entries(value ?? {})) if (typeof amount === "number") result[key] = amount
  return result
}

/** `name`, `*\/name` and `*\/*\/name` under `root`: the bounded depth project-local stores are looked for at. */
export function boundedNamed(root: string, name: string): readonly string[] {
  return [name, `*/${name}`, `*/*/${name}`].flatMap((pattern) => glob(root, pattern))
}

/** The local path of a `file:` URI, as Python's urlparse + unquote read it; other values unchanged. */
export function fileUriPath(value: string | undefined): string | null {
  if (value === undefined) return null
  const match = /^([A-Za-z][A-Za-z0-9+.-]*):(?:\/\/([^/?#]*))?([^?#]*)/.exec(value)
  if (match === null || match[1]?.toLowerCase() !== "file") return value
  const netloc = match[2] ?? ""
  const path = unquote(match[3] ?? "")
  if (netloc !== "" && netloc !== "localhost") return `//${netloc}${path}`
  if (path.length >= 3 && path[0] === "/" && path[2] === ":" && /[A-Za-z]/.test(path[1] ?? "")) return path.slice(1)
  return path
}

function unquote(value: string): string {
  return value.replace(/(?:%[0-9A-Fa-f]{2})+/g, (run) => {
    try {
      return decodeURIComponent(run)
    } catch (error) {
      if (error instanceof URIError) return run
      throw error
    }
  })
}

export function tagModel(value: Json | undefined): string | null {
  for (const item of asList(value) ?? []) {
    const tag = asText(item)
    if (tag !== undefined && tag.startsWith("model:")) return tag.slice("model:".length)
  }
  return null
}
