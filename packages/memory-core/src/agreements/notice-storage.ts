import { randomUUID } from "node:crypto"
import { join } from "node:path"

import { mkdir, readFileSync, rename, rm, writeFile } from "../fs/resilient"
import { syncJournalDirectory } from "../journal/fsync"
import type { AgreementRefusal } from "./render"

type WarnSink = (message: string, detail?: unknown) => void
export const AGREEMENTS_NOTICE_WATERMARK_FILENAME = "agreements-episodes.json"
const RELEASED_FILENAME = "agreements-flagged.json"
export const MAX_REFUSAL_KEYS = 256

export interface FlaggedWatermark {
  readonly version: 1
  readonly announced: readonly string[]
  readonly pending?: readonly AgreementRefusal[]
  readonly pendingKeys?: readonly string[]
  readonly delivered?: readonly string[]
}

// Only the lock holder may import the old file. Persist the import even when
// every current episode was already announced by the released client.
export async function loadWatermark(noticesDir: string, onWarn?: WarnSink) {
  const current = readWatermark(noticesDir)
  if (current !== undefined) return current ?? undefined
  const old = readWatermark(noticesDir, RELEASED_FILENAME)
  if (old) await writeWatermark(noticesDir, old, onWarn)
  return old ?? undefined
}

// Only a missing file (undefined) allows migration. An invalid file (null)
// must recover without importing a released client's later writes.
export function readWatermark(
  noticesDir: string,
  filename = AGREEMENTS_NOTICE_WATERMARK_FILENAME,
): FlaggedWatermark | null | undefined {
  let parsed: unknown
  try {
    parsed = JSON.parse(readFileSync(join(noticesDir, filename), "utf8"))
  } catch (error) {
    if (error instanceof SyntaxError) return null
    if (error instanceof Error && "code" in error && error.code === "ENOENT") return undefined
    throw error
  }
  if (!isWatermark(parsed)) return null
  return parsed
}

function isWatermark(value: unknown): value is FlaggedWatermark {
  if (value === null || typeof value !== "object" || Array.isArray(value)) return false
  if (!("version" in value) || value.version !== 1 || !("announced" in value)) return false
  if ("delivered" in value && !isKeyList(value.delivered)) return false
  if ("pendingKeys" in value && !isKeyList(value.pendingKeys)) return false
  if (
    "pending" in value &&
    !(
      Array.isArray(value.pending) &&
      value.pending.every(
        (item) => item && typeof item.text === "string" && Number.isSafeInteger(item.maxItems) && item.maxItems > 0,
      )
    )
  )
    return false
  return Array.isArray(value.announced) && value.announced.every((id) => typeof id === "string")
}

function isKeyList(value: unknown): boolean {
  return Array.isArray(value) && value.length <= MAX_REFUSAL_KEYS && value.every((key) => typeof key === "string")
}

export async function writeWatermark(
  noticesDir: string,
  watermark: FlaggedWatermark,
  onWarn?: WarnSink,
): Promise<void> {
  await mkdir(noticesDir, { recursive: true, mode: 0o700 })
  const target = join(noticesDir, AGREEMENTS_NOTICE_WATERMARK_FILENAME)
  const temporary = `${target}.tmp-${process.pid}-${randomUUID()}`
  try {
    await writeFile(temporary, `${JSON.stringify(watermark)}\n`, {
      encoding: "utf8",
      mode: 0o600,
      flag: "wx",
      flush: true,
    })
    await rename(temporary, target)
  } catch (error) {
    // Cleanup is best-effort: a failing rm must not replace the original write/rename error, but its
    // own failure is reported (#11353) before the original error propagates.
    await rm(temporary, { force: true }).catch((cleanupError: unknown) => {
      const detail = cleanupError instanceof Error && "code" in cleanupError ? cleanupError.code : cleanupError
      onWarn?.("[memory] Agreements watermark temporary-file cleanup failed:", detail)
    })
    throw error
  }
  try {
    await syncJournalDirectory(noticesDir)
  } catch (error) {
    if (!(error instanceof Error) || !("code" in error)) throw error
    // Rename already consumed this notice. A durability failure must not discard its announcement.
    onWarn?.("[memory] Published agreements watermark directory sync failed:", error.code)
  }
}
