import { describe, expect, test } from "bun:test"
import { readFileSync } from "node:fs"

import { MODELS_DEV_SOURCE_URL } from "./model-capabilities-snapshot"

// The committed snapshot is a data snapshot (#16749): models.dev at refresh time merged with hand-scoped entries, so it
// cannot be regenerated from the repository and compared. Its freshness check is this shape contract instead: exactly
// what `script/build-model-capabilities.ts` writes (the normalizer in model-capabilities-snapshot.ts, serialized with
// `JSON.stringify(snapshot, null, 2)` plus a newline). A hand edit that the producer could not have written fails here.
const snapshotPath = new URL("../../omo-opencode/src/generated/model-capabilities.generated.json", import.meta.url)

const ENTRY_FIELDS = new Set(["id", "family", "reasoning", "temperature", "toolCall", "modalities", "limit"])
const BOOLEAN_FIELDS = ["reasoning", "temperature", "toolCall"] as const
const MODALITY_FIELDS = new Set(["input", "output"])
const LIMIT_FIELDS = new Set(["context", "input", "output"])

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value)
}

function unknownKeys(record: Record<string, unknown>, allowed: ReadonlySet<string>): string[] {
  return Object.keys(record).filter((key) => !allowed.has(key))
}

function entryIssues(key: string, entry: unknown): string[] {
  if (!isRecord(entry)) return [`${key}: entry is not an object`]
  const issues = unknownKeys(entry, ENTRY_FIELDS).map((field) => `${key}: unknown field ${field}`)
  // A key is the bare id, or a provider-qualified `<provider>/<id>` for a provider whose entry
  // differs from the bare one (#17939); either way it ends with the lowercased id.
  if (typeof entry.id !== "string" || (entry.id.toLowerCase() !== key && !key.endsWith(`/${entry.id.toLowerCase()}`)))
    issues.push(`${key}: key is not id.toLowerCase()`)
  if ("family" in entry && (typeof entry.family !== "string" || entry.family === ""))
    issues.push(`${key}: family is not a non-empty string`)
  for (const field of BOOLEAN_FIELDS)
    if (field in entry && typeof entry[field] !== "boolean") issues.push(`${key}: ${field} is not a boolean`)
  if ("modalities" in entry) {
    const modalities = entry.modalities
    if (!isRecord(modalities)) issues.push(`${key}: modalities is not an object`)
    else {
      issues.push(...unknownKeys(modalities, MODALITY_FIELDS).map((field) => `${key}: unknown modalities.${field}`))
      for (const [field, list] of Object.entries(modalities))
        if (!Array.isArray(list) || list.length === 0 || list.some((item) => typeof item !== "string"))
          issues.push(`${key}: modalities.${field} is not a non-empty string list`)
    }
  }
  if ("limit" in entry) {
    const limit = entry.limit
    if (!isRecord(limit)) issues.push(`${key}: limit is not an object`)
    else {
      issues.push(...unknownKeys(limit, LIMIT_FIELDS).map((field) => `${key}: unknown limit.${field}`))
      for (const [field, value] of Object.entries(limit))
        if (!Number.isInteger(value) || Number(value) < 0) issues.push(`${key}: limit.${field} is not a whole number`)
    }
  }
  return issues
}

function snapshotShapeIssues(text: string): string[] {
  const snapshot: unknown = JSON.parse(text)
  if (!isRecord(snapshot)) return ["snapshot is not an object"]
  const issues: string[] = []
  if (text !== `${JSON.stringify(snapshot, null, 2)}\n`) issues.push("text is not JSON.stringify(snapshot, null, 2)")
  issues.push(
    ...unknownKeys(snapshot, new Set(["generatedAt", "sourceUrl", "models"])).map((k) => `unknown field ${k}`),
  )
  const { generatedAt, sourceUrl, models } = snapshot
  if (
    typeof generatedAt !== "string" ||
    Number.isNaN(Date.parse(generatedAt)) ||
    new Date(generatedAt).toISOString() !== generatedAt
  )
    issues.push("generatedAt is not an ISO timestamp")
  if (sourceUrl !== MODELS_DEV_SOURCE_URL) issues.push(`sourceUrl is not ${MODELS_DEV_SOURCE_URL}`)
  if (!isRecord(models) || Object.keys(models).length === 0) return [...issues, "models is not a non-empty object"]
  for (const [key, entry] of Object.entries(models)) issues.push(...entryIssues(key, entry))
  return issues
}

const committedText = readFileSync(snapshotPath, "utf8")

type EditableSnapshot = { generatedAt: unknown; sourceUrl: unknown; models: Record<string, Record<string, unknown>> }
type HandEdit = (snapshot: EditableSnapshot, firstEntry: Record<string, unknown>) => void

function editedSnapshot(edit: HandEdit): string {
  const snapshot: EditableSnapshot = JSON.parse(committedText)
  const firstEntry = Object.values(snapshot.models)[0]
  if (firstEntry === undefined) throw new Error("the committed snapshot has no entries")
  edit(snapshot, firstEntry)
  return `${JSON.stringify(snapshot, null, 2)}\n`
}

const HAND_EDITS: readonly (readonly [string, HandEdit, string])[] = [
  ["a string limit", (_, entry) => (entry.limit = { context: "128k" }), "limit.context is not a whole number"],
  ["a boolean written as text", (_, entry) => (entry.toolCall = "true"), "toolCall is not a boolean"],
  ["a field the producer never writes", (_, entry) => (entry.cost = 1), "unknown field cost"],
  [
    "a key that is not the lowercased id",
    (_, entry) => (entry.id = `${String(entry.id)}-renamed`),
    "key is not id.toLowerCase()",
  ],
  [
    "an empty modality list",
    (_, entry) => (entry.modalities = { input: [] }),
    "modalities.input is not a non-empty string list",
  ],
  [
    "a hand-typed timestamp",
    (snapshot) => (snapshot.generatedAt = "2026-12-11"),
    "generatedAt is not an ISO timestamp",
  ],
  ["a different source", (snapshot) => (snapshot.sourceUrl = "https://example.com/models.json"), "sourceUrl is not"],
]

describe("committed model-capabilities data snapshot", () => {
  test("#given the committed file #then it has exactly the shape the refresh producer writes", () => {
    expect(snapshotShapeIssues(committedText)).toEqual([])
  })

  test.each(HAND_EDITS)("#given a hand edit with %s #then the shape check fails", (_, edit, expected) => {
    const issues = snapshotShapeIssues(editedSnapshot(edit))
    expect(issues).toContainEqual(expect.stringContaining(expected))
  })

  test("#given the committed content re-serialized by hand #then the formatting check fails", () => {
    expect(snapshotShapeIssues(JSON.stringify(JSON.parse(committedText)))).toEqual([
      "text is not JSON.stringify(snapshot, null, 2)",
    ])
  })
})
