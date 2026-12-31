// Keep bare ids for existing needs-human notices and separate keys for other events.
// Read, decision and replacement run under the identity's notice lock.

import { randomUUID } from "node:crypto"
import { join } from "node:path"

import { mkdir, readFileSync, rename, rm, writeFile } from "../fs/resilient"
import type { GitMemoryRepo } from "../git"
import { syncJournalDirectory } from "../journal/fsync"
import { LockContentionError, createLockRecord, noticeLockPath, withLock } from "../locks"
import { agreementId } from "./format"
import type { AgreementRefusal } from "./render"
import { agreementItemsOf, readAgreementsAt } from "./ledger-file"
import type { AgreementItem } from "./types"

type WarnSink = NonNullable<ConsumeAgreementsNoticeOptions["onWarn"]>

export const AGREEMENTS_NOTICE_WATERMARK_FILENAME = "agreements-flagged.json"

export interface ConsumeAgreementsNoticeOptions {
  readonly noticesDir: string
  readonly locksDir: string
  readonly onNotice?: (item: AgreementItem) => void | Promise<void>
  readonly onRefusal?: (notice: AgreementRefusal) => void
  readonly waitTimeoutMs?: number
  /** Receives non-fatal warnings; defaults to a no-op so a host TUI is never written to. */
  readonly onWarn?: (message: string, detail?: unknown) => void
}

function pendingNotices(content: string | undefined): AgreementItem[] {
  const notices: AgreementItem[] = []
  for (const item of agreementItemsOf(content)) {
    const { proposal, ...rule } = item
    if (item.status === "needs-human" || item.cap) notices.push(rule)
    if (proposal) notices.push(item)
  }
  return notices
}

function noticeKey(item: AgreementItem): string {
  if (item.proposal) return "proposal:" + item.id
  if (!item.cap) return item.id
  const stamp = item.at ?? item.last ?? item.since
  return [item.cap, item.id, ...(stamp ? [stamp] : [])].join(":")
}

const MAX_REFUSAL_KEYS = 256

interface FlaggedWatermark {
  readonly version: 1
  readonly announced: readonly string[]
  readonly pending?: readonly AgreementRefusal[]
  readonly pendingKeys?: readonly string[]
  readonly delivered?: readonly string[]
}

// Refusing a rule need not create a commit. Keep the pending text only until a
// person-facing renderer consumes it, under the same identity lock as flags.
export async function queueAgreementRefusals(
  options: ConsumeAgreementsNoticeOptions,
  refusals: readonly AgreementRefusal[],
): Promise<void> {
  if (refusals.length === 0) return
  await withLock(
    noticeLockPath(options.locksDir),
    await createLockRecord("agreement refusal notice"),
    async () => {
      const current = readWatermark(options.noticesDir)
      const delivered = new Set(current?.delivered)
      const pending = new Map((current?.pending ?? []).map((item) => [agreementId(item.text), item]))
      // Refusals drain together. Coalesce the text per rule but keep distinct source keys.
      const pendingKeys = new Set(current?.pendingKeys)
      for (const { eventKey, text, maxItems } of refusals) {
        if (eventKey && delivered.has(eventKey)) continue
        if (eventKey) pendingKeys.add(eventKey)
        pending.set(agreementId(text), { text, maxItems })
      }
      if (pending.size === 0) return
      await writeWatermark(
        options.noticesDir,
        {
          version: 1,
          announced: current?.announced ?? [],
          pending: [...pending.values()],
          pendingKeys: [...pendingKeys].slice(-MAX_REFUSAL_KEYS),
          delivered: [...delivered],
        },
        options.onWarn,
      )
    },
    { waitTimeoutMs: options.waitTimeoutMs ?? 2_000 },
  )
}

export async function consumeAgreementsNoticeDelta(
  repo: GitMemoryRepo,
  options: ConsumeAgreementsNoticeOptions,
): Promise<readonly AgreementItem[]> {
  const head = await repo.head()
  if (head !== null) {
    const flagged = pendingNotices(await readAgreementsAt(repo, head))
    let watermark: FlaggedWatermark | undefined
    try {
      watermark = readWatermark(options.noticesDir)
    } catch {
      // Retry an anomalous optimistic read under the lock, preserving locked-path errors.
      watermark = undefined
    }
    // No mutation or notice is needed. A differing set, including an acknowledgement,
    // must still be read again under the lock before consuming or replacing the watermark.
    const announced = new Set(watermark?.announced)
    const flaggedIds = new Set(flagged.map(noticeKey))
    if (
      watermark !== undefined &&
      !(options.onRefusal && watermark.pending?.length) &&
      flaggedIds.size === announced.size &&
      [...flaggedIds].every((id) => announced.has(id))
    )
      return []
  }
  const record = await createLockRecord("agreements notice watermark")
  try {
    return await withLock(noticeLockPath(options.locksDir), record, () => consumeUnderLock(repo, options), {
      waitTimeoutMs: options.waitTimeoutMs ?? 2_000,
    })
  } catch (error) {
    if (error instanceof LockContentionError) return []
    throw error
  }
}

async function consumeUnderLock(
  repo: GitMemoryRepo,
  { noticesDir, onWarn, onNotice, onRefusal }: ConsumeAgreementsNoticeOptions,
): Promise<readonly AgreementItem[]> {
  const head = await repo.head()
  if (head === null) return []
  const flagged = pendingNotices(await readAgreementsAt(repo, head))
  const current = readWatermark(noticesDir)
  const announced = current && new Set(current.announced)
  const fresh = flagged.filter((item) => !announced?.has(noticeKey(item)))
  const next = [...new Set(flagged.map(noticeKey))].sort()
  const pending = current?.pending
  const pendingKeys = current?.pendingKeys ?? []
  const delivered = [...(current?.delivered ?? [])]
  if (pending && onRefusal) {
    for (const notice of pending) await onRefusal(notice)
    delivered.push(...pendingKeys)
  }
  for (const item of fresh) await onNotice?.(item)
  if (fresh.length > 0 || next.length !== announced?.size || (pending && onRefusal)) {
    await writeWatermark(
      noticesDir,
      {
        version: 1,
        announced: next,
        ...(!onRefusal && pending ? { pending, pendingKeys } : {}),
        ...(delivered.length > 0 && { delivered: delivered.slice(-MAX_REFUSAL_KEYS) }),
      },
      onWarn,
    )
  }
  return fresh
}

function readWatermark(noticesDir: string): FlaggedWatermark | undefined {
  let parsed: unknown
  try {
    parsed = JSON.parse(readFileSync(join(noticesDir, AGREEMENTS_NOTICE_WATERMARK_FILENAME), "utf8"))
  } catch (error) {
    if (error instanceof SyntaxError) return undefined
    if (error instanceof Error && "code" in error && error.code === "ENOENT") return undefined
    throw error
  }
  if (!isWatermark(parsed)) return undefined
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

async function writeWatermark(noticesDir: string, watermark: FlaggedWatermark, onWarn?: WarnSink): Promise<void> {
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
