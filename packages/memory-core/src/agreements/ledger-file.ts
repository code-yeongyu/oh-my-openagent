import { join, resolve } from "node:path"

import { readFile } from "../fs/resilient"
import type { GitMemoryRepo } from "../git"
import { parseMemoryFile, renderMemoryFile } from "../memfs"
import { stampReceipt } from "../tools/claim-frontmatter"
import { parseAgreementsLedger, serializeAgreementsLedger } from "./format"
import { changeStamp, latest } from "./join"
import { agreementModelText } from "./render"
import { legacyAgreementEvents, retirementReceipt, serializeAgreementEvents } from "./events"
import { AGREEMENTS_DESCRIPTION, AGREEMENTS_PATH, type AgreementItem, type FactsKnownAgreement } from "./types"

const committedLedgers = new Map<string, Promise<string | undefined>>()
const LEDGER_CACHE_SIZE = 32

export async function readAgreementsWorktree(repoDir: string): Promise<string | undefined> {
  try {
    return await readFile(join(repoDir, AGREEMENTS_PATH), "utf8")
  } catch (error) {
    if (error instanceof Error && "code" in error && error.code === "ENOENT") return undefined
    throw error
  }
}

export async function readAgreementsAt(repo: GitMemoryRepo, revision: string): Promise<string | undefined> {
  const read = async () => {
    if (!(await repo.lsTree(revision, AGREEMENTS_PATH)).includes(AGREEMENTS_PATH)) return undefined
    return repo.show(revision, AGREEMENTS_PATH)
  }
  // Symbolic and abbreviated revisions can move; only full object ids are immutable.
  if (!/^(?:[0-9a-f]{40}|[0-9a-f]{64})$/.test(revision)) return read()
  const key = `${resolve(repo.dir)}\0${revision}`
  const cached = committedLedgers.get(key)
  if (cached !== undefined) {
    committedLedgers.delete(key)
    committedLedgers.set(key, cached)
    return cached
  }
  const pending = read()
  committedLedgers.set(key, pending)
  pending.catch(() => {
    if (committedLedgers.get(key) === pending) committedLedgers.delete(key)
  })
  const oldest = committedLedgers.keys().next().value
  if (committedLedgers.size > LEDGER_CACHE_SIZE && oldest !== undefined) committedLedgers.delete(oldest)
  return pending
}

export function agreementLedgerOf(content: string | undefined, threshold?: number) {
  return parseAgreementsLedger(content === undefined ? "" : parseMemoryFile(content).body, undefined, threshold)
}

export function agreementItemsOf(content: string | undefined, threshold?: number): readonly AgreementItem[] {
  return agreementLedgerOf(content, threshold).items
}

export function renderAgreementsFile(
  existing: string | undefined,
  items: readonly AgreementItem[],
  receipts?: readonly string[],
  now?: number,
): string {
  const parsed = existing === undefined ? undefined : parseMemoryFile(existing)
  const ledger = parsed === undefined ? undefined : parseAgreementsLedger(parsed.body)
  // The first journal snapshots pre-upgrade dates; later ack/drop must not seed modern dates.
  const prior = ledger?.receipts ?? []
  const kept = receipts ?? (prior.length === 0 ? legacyAgreementEvents(ledger?.items ?? []) : prior)
  const retired = kept.length === 0 && items.find((item) => item.status === "retired" && !item.cap)
  const journal = retired ? [retirementReceipt(retired)] : kept
  const drops = new Map(ledger?.drops)
  const keptIds = new Set(items.map((item) => item.id))
  for (const item of ledger?.items ?? []) {
    if (!keptIds.has(item.id)) drops.set(item.id, changeStamp(latest(item.at, drops.get(item.id)), now))
  }
  const serialized = serializeAgreementsLedger(
    items,
    [...(ledger?.unparsed ?? []), ...serializeAgreementEvents(journal)],
    drops,
  )
  const body = serialized.length === 0 ? "" : `${serialized}\n`
  // Neither ledger writer (/agreements, the facts lane) is the memory tool, so the header follows the rule the hooks
  // enforce on every other writer: a user-record header is lowered to "mixed" and a legacy one is dropped.
  const frontmatter =
    parsed === undefined
      ? { description: AGREEMENTS_DESCRIPTION }
      : stampReceipt(parsed, parsed.frontmatter, body, undefined)
  return renderMemoryFile(frontmatter, body)
}

export function knownAgreementsOf(items: readonly AgreementItem[]): readonly FactsKnownAgreement[] {
  return items
    .filter((item) => item.status !== "retired")
    .map(({ id, scope, by, text, n }) => ({ id, scope, by, text: agreementModelText(text), n }))
}
