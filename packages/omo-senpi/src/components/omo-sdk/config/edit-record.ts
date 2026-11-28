import { randomBytes } from "node:crypto"
import { chmodSync, lstatSync, mkdirSync, readFileSync } from "node:fs"
import { join } from "node:path"

import type { ConfigContext } from "."
import { agentDirOf, isRecord } from "./engine"
import { type EditFile, isEditFile, syncDirectory, writeNewFileDurably } from "./edit-target"

const RECEIPT_ID = /^[0-9a-f]{32}$/
const SHA256 = /^[0-9a-f]{64}$/

/**
 * The private record of one edit, kept under `<agentDir>/omo-sdk/config-edits/<id>.json` (0600, directory 0700). It
 * holds the paths a receipt never shows; `revert` trusts only this record, never a path from its caller.
 */
export type EditRecord = {
  readonly id: string
  readonly file: EditFile
  readonly target: string
  readonly root: string
  /** Null when the edit created the file. */
  readonly backup: string | null
  readonly before_sha256: string
  readonly after_sha256: string
  readonly existed: boolean
  readonly changed_paths: readonly string[]
  /** The written file's device and inode, as decimal strings. */
  readonly dev: string
  readonly ino: string
  readonly created_at: string
}

export const newReceiptId = (): string => randomBytes(16).toString("hex")

const recordsDirectory = (context: ConfigContext): string => join(agentDirOf(context), "omo-sdk", "config-edits")

function assertRealDirectory(path: string): void {
  if (!lstatSync(path).isDirectory()) throw new Error("the config edit records directory is not a directory")
}

export function writeEditRecord(context: ConfigContext, record: EditRecord): void {
  const directory = recordsDirectory(context)
  mkdirSync(directory, { recursive: true, mode: 0o700 })
  assertRealDirectory(join(directory, ".."))
  assertRealDirectory(directory)
  chmodSync(directory, 0o700)
  writeNewFileDurably(join(directory, `${record.id}.json`), `${JSON.stringify(record, null, 2)}\n`, 0o600)
  syncDirectory(directory)
}

const isString = (value: unknown): value is string => typeof value === "string"

function isEditRecord(value: unknown, id: string): value is EditRecord {
  if (!isRecord(value)) return false
  const { file, target, root, backup, before_sha256, after_sha256, existed, changed_paths, dev, ino } = value
  return (
    value["id"] === id &&
    isEditFile(file) &&
    isString(target) &&
    isString(root) &&
    (backup === null || isString(backup)) &&
    isString(before_sha256) &&
    SHA256.test(before_sha256) &&
    isString(after_sha256) &&
    SHA256.test(after_sha256) &&
    typeof existed === "boolean" &&
    existed === (backup !== null) &&
    Array.isArray(changed_paths) &&
    changed_paths.every(isString) &&
    isString(dev) &&
    isString(ino)
  )
}

/** The record for a receipt id, or undefined for a malformed id or a missing, symlinked or unreadable record. */
export function readEditRecord(context: ConfigContext, id: unknown): EditRecord | undefined {
  if (!isString(id) || !RECEIPT_ID.test(id)) return undefined
  const path = join(recordsDirectory(context), `${id}.json`)
  if (lstatSync(path, { throwIfNoEntry: false })?.isFile() !== true) return undefined
  let parsed: unknown
  try {
    parsed = JSON.parse(readFileSync(path, "utf-8"))
  } catch (error) {
    if (error instanceof SyntaxError) return undefined
    throw error
  }
  return isEditRecord(parsed, id) ? parsed : undefined
}
