import { readdirSync, readFileSync } from "node:fs"
import { isAbsolute, join } from "node:path"

// omo#16610: one file per connector in the records dir, `<id>.json`. Read strictly: a file of any other shape is skipped
// and reported (acceptance 4), and every other connector still registers. The id and key grammars are dori-link's own
// (acceptance 5), so a connector the gateway would refuse is never given a unit.

/** dori-link's adapter id: lowercase, starts with a letter or digit, at most 64 characters. */
export const CONNECTOR_ID = /^[a-z0-9][a-z0-9._-]{0,63}$/
/** dori-link's canonical public key text: 32 bytes as base64url, no padding. */
const KEY_TEXT = /^[A-Za-z0-9_-]{42}[AEIMQUYcgkosw048]$/
const RECORD_VERSION = 1

export type ConnectorRecord = {
  readonly id: string
  readonly key: string
  /** The prebuilt, self-contained bundle (`bun build --target=bun`): an absolute path, never a source tree. */
  readonly bundle: string
}

export type SkippedRecord = { readonly file: string; readonly reason: string }

const exactKeys = (value: Record<string, unknown>, keys: readonly string[]): boolean => {
  const present = Object.keys(value)
  return present.length === keys.length && keys.every((key) => present.includes(key))
}

/** One record from its file's text, or why it is not one. */
export function parseConnectorRecord(file: string, text: string): ConnectorRecord | SkippedRecord {
  let value: unknown
  try {
    value = JSON.parse(text)
  } catch (error) {
    if (error instanceof SyntaxError) return { file, reason: "not_json" }
    throw error
  }
  if (typeof value !== "object" || value === null || Array.isArray(value)) return { file, reason: "not_an_object" }
  const record = value as Record<string, unknown>
  if (record["v"] !== RECORD_VERSION) return { file, reason: "unknown_version" }
  if (!exactKeys(record, ["v", "id", "key", "bundle"])) return { file, reason: "unexpected_members" }
  const { id, key, bundle } = record
  if (typeof id !== "string" || !CONNECTOR_ID.test(id)) return { file, reason: "bad_id" }
  if (file !== `${id}.json`) return { file, reason: "id_not_file_name" }
  if (typeof key !== "string" || !KEY_TEXT.test(key)) return { file, reason: "bad_key" }
  if (typeof bundle !== "string" || !isAbsolute(bundle) || /[\u0000-\u001f\u007f]/.test(bundle))
    return { file, reason: "bad_bundle_path" }
  return { id, key, bundle }
}

const isRecord = (parsed: ConnectorRecord | SkippedRecord): parsed is ConnectorRecord => "bundle" in parsed

/** Every record in `dir`; a missing dir is none. Files that are not records are listed, never thrown. */
export function readConnectorRecords(dir: string): {
  readonly records: readonly ConnectorRecord[]
  readonly skipped: readonly SkippedRecord[]
} {
  let files: string[]
  try {
    files = readdirSync(dir).filter((name) => name.endsWith(".json"))
  } catch (error) {
    if (error instanceof Error && "code" in error && error.code === "ENOENT") return { records: [], skipped: [] }
    throw error
  }
  const records: ConnectorRecord[] = []
  const skipped: SkippedRecord[] = []
  for (const file of files.toSorted()) {
    let text: string
    try {
      text = readFileSync(join(dir, file), "utf8")
    } catch (error) {
      skipped.push({
        file,
        reason: error instanceof Error && "code" in error ? `unreadable_${String(error.code)}` : "unreadable",
      })
      continue
    }
    const parsed = parseConnectorRecord(file, text)
    if (isRecord(parsed)) records.push(parsed)
    else skipped.push(parsed)
  }
  return { records, skipped }
}
