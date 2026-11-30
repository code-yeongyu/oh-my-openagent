// This device's verified view of the account's sequence. It starts from the pinned trust anchor,
// walks every served row through the client chain, and extends on demand as the engine pulls. A
// row is usable only after the chain verified it. A cryptographic refusal is remembered with its
// reason and nothing after it is verified. A row the device cannot read, or a keyring row whose
// `/entries` and `/keys` answers disagree, is counted (reason only, never content) and holds the
// rows after it as pending: each row links to the one before it, so nothing past an unresolved row
// can be verified, and the next read retries. A disagreement is held as `inconsistent` and an unreadable row as
// `unreadable`, so the status can tell an inconsistent server from a gap. The same disagreement is not read from
// `/keys` again until a doubling backoff passes; a changed `/entries` answer for the held row is read at once.
// Epoch keys open only from wraps the verified chain minted.

import type { ChainAnchor } from "../crypto/anchor.ts"
import { type AcceptedBatch, appendEntries, type ChainRejection, type ChainState, emptyChain } from "../crypto/chain.ts"
import type { BatchEntry, KeyringEntry, SyncEntry } from "../crypto/entry.ts"
import { createRejectionCounter, type RejectionCounter } from "../crypto/rejection.ts"
import type { DeviceKeyring } from "../keyring-port.ts"
import type { ChainRow } from "../recovery/ports.ts"
import { ownMaterial } from "../recovery/keyring-append.ts"
import { committedWrap, expectedHistory } from "../recovery/served-chain.ts"
import type { AccountHttp } from "./http.ts"

export type ChainPosition =
  | { readonly kind: "batch"; readonly batch: AcceptedBatch }
  | { readonly kind: "keyring" }
  | { readonly kind: "vetoed" }
  | { readonly kind: "refused"; readonly reason: ChainRejection }
  /** Held behind a row this device cannot use yet: one it cannot read, or one `/entries` and `/keys` disagree on. */
  | { readonly kind: "pending"; readonly reason: HeldReason }
  | { readonly kind: "unknown" }

export type HeldReason = "unreadable" | "inconsistent"

/** The first wait before an identical `/entries`-`/keys` disagreement is read again; each identical answer doubles it. */
export const DISAGREEMENT_BACKOFF_MS = 60_000
const DISAGREEMENT_BACKOFF_MAX_MS = 30 * 60_000

export interface AccountChain {
  readonly account: string
  state(): ChainState
  /** Verifies served rows until `seq` is known (or the chain refuses before it). */
  reach(seq: number): Promise<ChainPosition>
  /** The verified link at `seq`, or null when the chain has not verified that position. */
  linkAt(seq: number): string | null
  /** The epoch key this device holds for `epoch`, opened from its own committed wrap. */
  epochKey(epoch: number): Promise<Uint8Array<ArrayBuffer> | null>
  isMember(): boolean
  /**
   * Walks this device's own batch, which the service just appended at `entry.seq`, onto the verified chain without
   * reading it back: the next seal on that base needs its link (#14476). It goes through the same checks as a served
   * row and is taken only when it extends the verified head and verifies; otherwise the next reach reads as before.
   */
  acceptOwn(entry: BatchEntry): Promise<void>
}

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value)

const isServedRow = (value: unknown): value is ChainRow =>
  isRecord(value) && Number.isSafeInteger(value["seq"]) && (value["kind"] === "batch" || value["kind"] === "keyring")

// The chain entry for one served row, or null when the row is unreadable or is a keyring row whose
// `/entries` digest or keyring link disagrees with the full record `/keys` served.
const toEntry = (row: unknown, keys: ReadonlyMap<number, KeyringEntry>): SyncEntry | null => {
  if (!isServedRow(row)) return null
  if (row.kind === "batch") return { ...row, kind: "batch", keyring_link: null } satisfies BatchEntry
  const full = keys.get(row.seq)
  return full !== undefined && full.digest === row.digest && full.keyring_link === row.keyring_link ? full : null
}

export async function openAccountChain(input: {
  readonly account: string
  readonly anchor: ChainAnchor
  readonly keyring: DeviceKeyring
  readonly http: AccountHttp
  readonly rejections: RejectionCounter
  readonly now?: () => number
}): Promise<AccountChain> {
  const { account, keyring, http, rejections } = input
  const now = input.now ?? Date.now
  let state = emptyChain(account, input.anchor)
  const positions = new Map<number, ChainPosition>()
  const links = new Map<number, string>()
  let refusedAt: number | null = null
  let held: { readonly from: number; readonly reason: HeldReason } | null = null
  // The last keyring row `/entries` and `/keys` disagreed on: both answers as served, and when to read `/keys` again.
  let disagreement: {
    readonly seq: number
    readonly entries: string
    readonly keys: string
    readonly delay: number
    readonly retryAt: number
  } | null = null
  const keys = new Map<number, Uint8Array<ArrayBuffer>>()
  let keysEpoch = -1

  // One served page: every row up to the first one this device cannot use is walked through the
  // chain; that row is counted and holds the rest. Returns how many rows the page carried.
  const readPage = async (): Promise<number> => {
    const after = state.head?.seq ?? 0
    const rows = await http.listEntriesAfter(after)
    if (rows === null) throw new Error("account sync: the entries read did not answer a list")
    if (rows.length === 0) return 0
    // The held row comes first again with the same `/entries` answer inside its backoff: nothing new to check.
    const first = rows[0]
    if (
      disagreement !== null &&
      now() < disagreement.retryAt &&
      isServedRow(first) &&
      first.seq === disagreement.seq &&
      JSON.stringify(first) === disagreement.entries
    ) {
      held = { from: disagreement.seq, reason: "inconsistent" }
      return rows.length
    }
    const keyring = rows.some((row) => isRecord(row) && row["kind"] === "keyring") ? await http.listKeys() : []
    if (keyring === null) throw new Error("account sync: the keyring read did not answer a list")
    const bySeq = new Map(keyring.filter(isRecord).map((entry) => [entry.seq, entry]))
    const entries: SyncEntry[] = []
    for (const row of rows) {
      const entry = toEntry(row, bySeq)
      if (entry === null) {
        if (isServedRow(row)) {
          rejections.record("keyring_mismatch")
          held = { from: row.seq, reason: "inconsistent" }
          disagree(row, bySeq.get(row.seq))
        } else {
          rejections.record("entry_unreadable")
          held = { from: after + entries.length + 1, reason: "unreadable" }
        }
        break
      }
      if (entry.seq === disagreement?.seq) disagreement = null
      entries.push(entry)
    }
    if (entries.length > 0) await walk(entries)
    return rows.length
  }

  // Remembers a disagreement: the same pair of answers doubles the wait before `/keys` is read again, any other starts over.
  const disagree = (row: ChainRow, full: unknown): void => {
    const answer = { seq: row.seq, entries: JSON.stringify(row), keys: JSON.stringify(full ?? null) }
    const same =
      disagreement !== null &&
      disagreement.seq === answer.seq &&
      disagreement.entries === answer.entries &&
      disagreement.keys === answer.keys
    const delay =
      same && disagreement !== null
        ? Math.min(disagreement.delay * 2, DISAGREEMENT_BACKOFF_MAX_MS)
        : DISAGREEMENT_BACKOFF_MS
    disagreement = { ...answer, delay, retryAt: now() + delay }
  }

  const adopt = (entries: readonly SyncEntry[], walked: Awaited<ReturnType<typeof appendEntries>>): void => {
    for (const step of walked.steps) {
      if (step.kind === "batch") positions.set(step.batch.seq, { kind: "batch", batch: step.batch })
      else positions.set(step.seq, step.kind === "keyring" ? { kind: "keyring" } : { kind: "vetoed" })
    }
    for (const entry of entries) {
      if (entry.seq <= (walked.state.head?.seq ?? 0)) links.set(entry.seq, entry.link)
    }
    state = walked.state
    if (!walked.ok) {
      positions.set(walked.seq, { kind: "refused", reason: walked.reason })
      refusedAt = walked.seq
    }
  }

  const walk = async (entries: SyncEntry[]): Promise<void> =>
    adopt(entries, await appendEntries(state, entries, rejections))

  const acceptOwn = async (entry: BatchEntry): Promise<void> => {
    if (refusedAt !== null || held !== null || (state.head?.seq ?? 0) !== entry.seq - 1) return
    // A trial walk with its own counter: an own entry that does not verify is left to the served read.
    const walked = await appendEntries(state, [entry], createRejectionCounter())
    if (walked.ok) adopt([entry], walked)
  }

  // Pages until `target` is verified, the server has no more rows, or a row stops the walk. The
  // service serves at most one page per read, so a single read can miss rows (and membership).
  const extend = async (target: number): Promise<void> => {
    held = null
    for (;;) {
      const before = state.head?.seq ?? 0
      const served = await readPage()
      const head = state.head?.seq ?? 0
      if (served === 0 || refusedAt !== null || held !== null || head >= target || head === before) return
    }
  }

  const reach = async (seq: number): Promise<ChainPosition> => {
    if (refusedAt === null && (state.head?.seq ?? 0) < seq) await extend(seq)
    const known = positions.get(seq)
    if (known !== undefined) return known
    if (refusedAt !== null && seq > refusedAt) return positions.get(refusedAt) ?? { kind: "unknown" }
    if (held !== null && seq >= held.from) return { kind: "pending", reason: held.reason }
    return { kind: "unknown" }
  }

  const epochKey = async (epoch: number): Promise<Uint8Array<ArrayBuffer> | null> => {
    const authority = state.authority
    if (authority === null) return null
    if (keysEpoch !== authority.epoch) {
      const wrap = committedWrap(state, authority.epoch, `device:${keyring.principal().id}`)
      const material =
        wrap === null ? null : await ownMaterial(keyring, account, wrap, expectedHistory(authority, authority.epoch))
      if (material === null) return null
      keys.clear()
      keys.set(material.epoch, new Uint8Array(material.current))
      for (const older of material.history) keys.set(older.epoch, new Uint8Array(older.key))
      keysEpoch = authority.epoch
    }
    return keys.get(epoch) ?? null
  }

  await extend(Number.MAX_SAFE_INTEGER)
  return {
    account,
    state: () => state,
    reach,
    linkAt: (seq) => links.get(seq) ?? null,
    epochKey,
    isMember: () => state.authority?.members.has(keyring.principal().id) === true,
    acceptOwn,
  }
}
