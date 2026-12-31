// Keep bare ids for existing needs-human notices and separate keys for other events.
// Read, decision and replacement run under the identity's notice lock.

import type { GitMemoryRepo } from "../git"
import { LockContentionError, createLockRecord, noticeLockPath, withLock } from "../locks"
import { agreementId } from "./format"
import type { AgreementRefusal } from "./render"
import { agreementItemsOf, readAgreementsAt } from "./ledger-file"
import type { AgreementItem } from "./types"

import { loadWatermark, readWatermark, writeWatermark, MAX_REFUSAL_KEYS, type FlaggedWatermark } from "./notice-storage"

export { AGREEMENTS_NOTICE_WATERMARK_FILENAME } from "./notice-storage"

export interface ConsumeAgreementsNoticeOptions {
  readonly noticesDir: string
  readonly needsHumanThreshold?: number
  readonly locksDir: string
  readonly onNotice?: (item: AgreementItem) => void | Promise<void>
  readonly onRefusal?: (notice: AgreementRefusal) => void
  readonly waitTimeoutMs?: number
  /** Receives non-fatal warnings; defaults to a no-op so a host TUI is never written to. */
  readonly onWarn?: (message: string, detail?: unknown) => void
}

function pendingNotices(content: string | undefined, threshold?: number): AgreementItem[] {
  const notices: AgreementItem[] = []
  for (const item of agreementItemsOf(content, threshold)) {
    const { proposal, proposalAt: _proposalAt, ...rule } = item
    if (item.status === "needs-human" || item.cap) notices.push(rule)
    if (proposal) notices.push(item)
  }
  return notices
}

function noticeKey(item: AgreementItem): string {
  if (item.proposal) return ["proposal", item.id, item.proposalAt].filter(Boolean).join(":")
  if (!item.cap) return item.ack ? item.id + ":" + item.ack : item.id
  const stamp = item.at ?? item.since
  return [item.cap, item.id, ...(stamp ? [stamp] : [])].join(":")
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
      const current = await loadWatermark(options.noticesDir, options.onWarn)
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
    const flagged = pendingNotices(await readAgreementsAt(repo, head), options.needsHumanThreshold)
    let watermark: FlaggedWatermark | undefined
    try {
      watermark = readWatermark(options.noticesDir) ?? undefined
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
  { noticesDir, onWarn, onNotice, onRefusal, needsHumanThreshold }: ConsumeAgreementsNoticeOptions,
): Promise<readonly AgreementItem[]> {
  const head = await repo.head()
  if (head === null) return []
  const flagged = pendingNotices(await readAgreementsAt(repo, head), needsHumanThreshold)
  const current = await loadWatermark(noticesDir, onWarn)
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
