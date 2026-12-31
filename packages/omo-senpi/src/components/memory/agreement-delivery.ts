import { randomUUID } from "node:crypto"
import { join } from "node:path"
import {
  createLockRecord,
  episodes,
  normalizeAgreementText,
  noticeLockPath,
  readLedger,
  syncJournalDirectory,
  withLock,
  type Episode,
  type GitMemoryRepo,
} from "@oh-my-opencode/memory-core"
import { mkdir, readFile, writeFile, rename, rm } from "@oh-my-opencode/memory-core/fs"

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

async function readOptional(path: string): Promise<unknown> {
  try {
    return JSON.parse(await readFile(path, "utf8"))
  } catch (error) {
    if (error instanceof Error && "code" in error && error.code === "ENOENT") return undefined
    throw error
  }
}

function strings(value: unknown): value is string[] {
  return Array.isArray(value) && value.every((key) => typeof key === "string")
}

async function importReleased(options: Delivery, sent: Set<string>) {
  // Both releases announced IDs only. They identify the episode before the first clear.
  const prior = await readOptional(join(options.noticesDir, "agreements-flagged.json"))
  if (prior === undefined) return
  if (
    !prior ||
    typeof prior !== "object" ||
    !("version" in prior) ||
    prior.version !== 1 ||
    !("announced" in prior) ||
    !strings(prior.announced)
  )
    throw new Error("Invalid released agreement watermark")
  for (const id of prior.announced) sent.add(JSON.stringify([id, []]))
}

function notice(group: readonly Episode[], limit: number): AgreementNoticeRecord | undefined {
  const first = group[0]
  if (!first) return
  const text = displayLine(first.rule.text)
  if (group.every((item) => item.kind === "refusal")) return { text, maxItems: limit }
  if (first.kind === "flag" && group.length === 1) {
    const { id, n, by } = first.rule
    return { id, n, by, text }
  }
  const details = new Set<string>()
  for (const item of group) {
    const { id } = item.rule
    switch (item.kind) {
      case "refusal":
        details.add("The list was full. Use /agreements drop <id> to make room.")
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

async function publish(options: Delivery, path: string, sent: Set<string>) {
  await mkdir(options.noticesDir, { recursive: true, mode: 0o700 })
  const temporary = path + ".tmp-" + randomUUID()
  try {
    await writeFile(temporary, JSON.stringify([...sent]) + "\n", { flag: "wx", mode: 0o600, flush: true })
    await rename(temporary, path)
  } catch (error) {
    await rm(temporary, { force: true }).catch((detail) =>
      options.onWarn?.("[memory] Agreement watermark cleanup failed", detail),
    )
    throw error
  }
  try {
    await syncJournalDirectory(options.noticesDir)
  } catch (error) {
    options.onWarn?.(
      "[memory] Published agreements watermark directory sync failed",
      error instanceof Error && "code" in error ? error.code : error,
    )
  }
}

export async function deliverNotices(repo: GitMemoryRepo, options: Delivery) {
  const { noticesDir, locksDir, threshold } = options
  const path = join(noticesDir, "agreement-episodes.json")
  await mkdir(locksDir, { recursive: true, mode: 0o700 })
  return withLock(
    noticeLockPath(locksDir),
    await createLockRecord("agreement notices"),
    async () => {
      const view = await readLedger(repo, "HEAD", { threshold })
      const prior = await readOptional(path)
      if (prior !== undefined && !strings(prior)) throw new Error("Invalid agreement episodes")
      const sent = new Set(prior)
      const oldSize = sent.size
      await importReleased(options, sent).catch((error) =>
        options.onWarn?.("[memory] Cannot read released agreements watermark", error),
      )
      const groups = new Map<string, Episode[]>()
      for (const item of episodes(view)) {
        if (sent.has(item.key)) continue
        const key = normalizeAgreementText(item.rule.text)
        const group = groups.get(key)
        if (group) group.push(item)
        else groups.set(key, [item])
      }
      const delivered: AgreementNoticeRecord[] = []
      try {
        if (!groups.size && (prior === undefined || oldSize !== sent.size)) await publish(options, path, sent)
        for (const group of groups.values()) {
          const record = notice(group, options.limit)
          if (!record) continue
          await options.append(record)
          delivered.push(record)
          for (const item of group) sent.add(item.key)
          await publish(options, path, sent)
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
