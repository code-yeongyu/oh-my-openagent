import {
  agreementModelText,
  createLockRecord,
  episodes,
  ended,
  groupNotices,
  holdText,
  readEpisodes,
  publishEpisodes,
  noticeLockPath,
  readLedger,
  withLock,
  type Episode,
  type GitMemoryRepo,
} from "@oh-my-opencode/memory-core"
import { mkdir } from "@oh-my-opencode/memory-core/fs"

import type { AgreementNoticeRecord } from "./agreement-notice"
import { displayLine } from "./commands/types"

interface Delivery {
  readonly noticesDir: string
  readonly locksDir: string
  readonly threshold: number
  readonly limit: number
  readonly append: (record: AgreementNoticeRecord) => void
  readonly onWarn?: (message: string, detail?: unknown) => void
}

function notice(group: readonly Episode[], limit: number): AgreementNoticeRecord | undefined {
  const first = group[0]
  if (!first) return
  const text = agreementModelText(first.rule)
  const reasons = new Set(group.map((item) => (item.kind === "refusal" ? item.rule.why : "other")))
  if (first.kind === "refusal" && reasons.size === 1)
    return { text, maxItems: limit, ...(first.rule.why && { why: first.rule.why }) }
  if (first.kind === "flag" && group.length === 1) {
    const { id, n, by } = first.rule
    return { id, n, by, text }
  }
  const details = new Set<string>()
  for (const item of group) {
    const { id } = item.rule
    switch (item.kind) {
      case "refusal":
        details.add(
          item.rule.why ? holdText(item.rule.why) : "The list was full. Use /agreements drop <id> to make room.",
        )
        break
      case "eviction":
        details.add(`Evicted to make room. Use /agreements restore ${id} to bring it back.`)
        break
      case "proposal":
        details.add(
          `Retirement proposed for ${id} because ${displayLine(item.rule.proposal?.reason ?? "")}. Review with /agreements explain ${id}.`,
        )
        break
      case "flag":
        details.add(`Agreement NEEDS-HUMAN ${id} (recorded x${item.rule.n}). Ask before acting on a conflict.`)
        break
    }
  }
  return { text, details: [...details].join(" ") }
}

export async function deliverNotices(repo: GitMemoryRepo, options: Delivery) {
  const { locksDir, threshold } = options
  await mkdir(locksDir, { recursive: true, mode: 0o700 })
  return withLock(
    noticeLockPath(locksDir),
    await createLockRecord("agreement notices"),
    async () => {
      const view = await readLedger(repo, "HEAD", { threshold })
      const { sent, changed } = await readEpisodes(options)
      const groups = groupNotices(
        episodes(view).filter(
          (item) =>
            !sent.has(item.key) &&
            !(item.kind === "refusal" && (item.rule.why === "no_target" || item.rule.why === "conflict")),
        ),
      )
      const delivered: AgreementNoticeRecord[] = []
      try {
        if (!groups.length && changed) await publishEpisodes(options, sent)
        for (const group of groups) {
          const current = group.filter((item) => !ended(item.rule, Date.now()))
          const record = notice(current, options.limit)
          if (!record) continue
          await options.append(record)
          delivered.push(record)
          for (const item of current) sent.add(item.key)
          await publishEpisodes(options, sent)
        }
      } catch (error) {
        // An interrupted later group must not hide the model notices already delivered.
        if (!delivered.length) throw error
        options.onWarn?.("[memory] agreements watermark or subsequent delivery failed", error)
      }
      return delivered.length ? delivered : undefined
    },
    { waitTimeoutMs: 2000 },
  )
}
