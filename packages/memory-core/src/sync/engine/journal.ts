// The apply journal in `<gitDir>/omo-sync/` (sync-design §5). Incoming batches move
// downloaded -> verified on their own record; the cycle that applies them moves
// merged -> rendered -> committed -> checkpointed as one unit and lists the batches it covers.
// The applied cursor moves only at `checkpointed`; the event cursor (newest advertised head) is
// kept apart and never decides what is pulled. Outgoing ops are journaled as `pending` the moment
// they are captured, before anything is rendered.

import { randomBytes } from "node:crypto"

import { existsSync, readdir, rename, rm } from "../../fs/resilient"
import { join } from "node:path"

import { readJson, removeAtomic, TEMP_MARK, writeJson } from "./atomic"
import { engineStateFile, journalDir } from "./journal-paths"
import { type KeptBackFiles, parseKeptBack } from "./kept-back-copy"
import { Outbox, type PendingOps } from "./outbox"
import type { PulledEntry, RefusalCode } from "./ports"

export type IncomingStage = "downloaded" | "verified"
export type CycleStage = "merged" | "rendered" | "committed" | "checkpointed"

export interface WireItem {
  readonly key: string
  /** base64 of the item's CRDT update */
  readonly ops: string
}

export interface IncomingRecord {
  readonly entry: PulledEntry
  readonly stage: IncomingStage
  readonly items: readonly WireItem[]
  readonly snapshot: boolean
}

export interface CycleRecord {
  readonly id: string
  readonly stage: CycleStage
  readonly first: number
  readonly last: number
  readonly batches: readonly PulledEntry[]
  readonly keys: readonly string[]
  readonly treeId: string | null
  /** Peers whose owed edits this cycle renders (#12284 review H1); absent in an older journal. */
  readonly owedPrincipals?: readonly string[]
}

/** A key whose working file lags its item doc: a cycle skipped rendering over a held edit (#12284 review H1). */
export interface OwedRender {
  readonly key: string
  /** The batch authors whose edit is owed, for the render commit's Sync-Principals. */
  readonly principals: readonly string[]
}

/**
 * Items held out of the push, since the cycle that first held any and for how many cycles in a row
 * (#12284). `stuck` keys are queued ops this device cannot wind back, which shrinking will not fix;
 * `prints` fingerprint each capture-held file (working text and doc version) so an unchanged one is
 * not diffed again.
 */
export interface HeldItems {
  readonly keys: readonly string[]
  readonly stuck?: readonly string[]
  readonly since: number
  readonly cycles: number
  readonly prints?: Readonly<Record<string, string>>
}

/**
 * One render step of a cycle, appended to `renders/<cycle id>/` and never rewritten. The render is
 * staged at `stagedPath(id, seq)` BEFORE this record is written and moved into place after it, so
 * whether it landed is decidable on any resume: a write landed iff its staged file is gone; a
 * delete landed iff its staged file exists (the working file was moved there, or a marker was
 * written when there was no file). `frontier` is the item doc's version the text was rendered at.
 * `path` is the on-disk spelling the render landed at: after a delete landed, the file is gone,
 * so a resume can no longer resolve that spelling from the tree, and staging must use the
 * recorded one instead (#12158 item 2). Records an older build wrote carry no `path`.
 */
export interface RenderRecord {
  readonly seq: number
  readonly key: string
  readonly frontier: string
  readonly hash: string
  readonly text: string | null
  readonly path?: string
}

export interface EngineState {
  /** The newest seq verified, applied and checkpointed on this device. */
  readonly applied: number
  /** The newest head the event stream advertised; a trigger only. */
  readonly eventHead: number
  readonly refused: number
  /** Received items dropped because their key may never reach this device's files (#12147); never pauses. */
  readonly rejectedItems: number
  /**
   * Items the last cycle held out of the push because one change to each exceeds the batch bound
   * (#12284), since the cycle that first held any, and for how many cycles in a row; null when none.
   */
  readonly held: HeldItems | null
  /** Working files the last cycle kept back because their name can never be an item (#15912); null when none. */
  readonly keptBack: KeptBackFiles | null
  /** Keys whose file still owes a peer's edit; discharged by the cycle that renders them. */
  readonly owed: readonly OwedRender[]
  readonly cycle: CycleRecord | null
  /** The entry the pull stopped at; cleared once a later pull verifies past it. */
  readonly paused: { readonly seq: number; readonly code: RefusalCode } | null
  readonly lastSyncedAt: number | null
  /**
   * The memories the catch-up after this device's latest offline gap updated (engine.ts says what a gap is); null
   * when the latest entries it received came in with no gap before them, or it has received none.
   */
  readonly updatedWhileOffline: number | null
  /** The device peer this journal was created under. */
  readonly peer: string | null
  /**
   * The memory space (hex id) this journal's cursor, outbox and item docs belong to; null in a journal
   * an older build wrote. The account feed carries every space, so a cursor is only valid in its own.
   */
  readonly space: string | null
  /** The account whose chain this journal synced (#14481); null in a journal an older build wrote. */
  readonly account: string | null
}

const EMPTY_STATE: EngineState = {
  applied: 0,
  eventHead: 0,
  refused: 0,
  rejectedItems: 0,
  held: null,
  keptBack: null,
  owed: [],
  cycle: null,
  paused: null,
  lastSyncedAt: null,
  updatedWhileOffline: null,
  peer: null,
  space: null,
  account: null,
}

/**
 * Written beside the state since the offline count means what engine.ts says (#14121): an older build wrote
 * `updatedWhileOffline` after every catch-up, so a state without this version holds a count that is not an offline
 * count, and it is dropped the first time an upgraded engine reads it (#14150).
 */
const OFFLINE_COUNT_VERSION = 2

type StoredState = Partial<EngineState> & { readonly offlineCountVersion?: number }

export class SyncJournal {
  readonly dir: string
  readonly tmpDir: string
  /** Captured ops waiting to be pushed: an index in pending.json, the ops in `pending/` (#12286). */
  readonly outbox: Outbox

  constructor(gitDir: string) {
    this.dir = journalDir(gitDir)
    this.tmpDir = join(this.dir, "tmp")
    this.outbox = new Outbox(this.dir)
  }

  async state(): Promise<EngineState> {
    // A state written by an older build lacks newer fields; they read as their empty value.
    const { offlineCountVersion, ...stored } = await readJson<StoredState>(engineStateFile(this.dir), EMPTY_STATE)
    // A kept-back record this build cannot name (a newer build's rule, a damaged entry) reads as none: the next cycle
    // records the set this build detects, so no surface ever turns an unknown rule into a sentence.
    const keptBack = parseKeptBack((stored.keptBack as unknown) ?? null)
    return {
      ...EMPTY_STATE,
      ...stored,
      keptBack: keptBack === "invalid" ? null : keptBack,
      ...(offlineCountVersion === OFFLINE_COUNT_VERSION ? {} : { updatedWhileOffline: null }),
    }
  }

  async updateState(patch: Partial<EngineState>): Promise<EngineState> {
    const next = { ...(await this.state()), ...patch }
    await writeJson(engineStateFile(this.dir), { ...next, offlineCountVersion: OFFLINE_COUNT_VERSION })
    return next
  }

  /**
   * A journal names the device peer it was created under. One from another peer arrived with a
   * copied repo: its pending ops are that device's to push, so it is retired, never resumed.
   * A journal also names the space it syncs: the account feed carries every space, so its cursor,
   * outbox and item docs mean nothing in another one. After the repository moves to a new space
   * (#13720) the journal is retired, and the caller reloads the item store empty so the next capture
   * adopts the whole working tree into the new space. Answers whether the store must be reloaded.
   */
  async claim(peer: string, space: string, legacySpace?: string, log?: (line: string) => void): Promise<boolean> {
    const state = await this.state()
    const owner = state.peer
    const otherPeer = owner !== null && owner !== peer
    const otherSpace = state.space !== null ? state.space !== space : owner !== null && legacySpace !== undefined
    if (otherPeer) {
      log?.(`sync: journal belongs to peer ${owner}, this device is ${peer}; retiring it`)
      await this.retire()
    } else if (otherSpace) {
      log?.("sync: journal belongs to another memory space; retiring it and adopting the working tree")
      await this.retire()
    }
    // The account stamp is the device's sign-in, not the retired journal's content: a fresh journal keeps it, or an
    // offline restart would ask whose memory this is (#14491 review r9 Opus L1).
    if (owner !== peer || state.space !== space || otherSpace)
      await this.updateState({ peer, space, account: state.account })
    return otherSpace && !otherPeer
  }

  /**
   * Moves the whole journal aside (another device's, carried by a copied repo, or another space's, after
   * the repository moved to a new space); a fresh one starts empty.
   */
  async retire(): Promise<void> {
    try {
      await rename(this.dir, `${this.dir}.retired-${Date.now()}-${randomBytes(4).toString("hex")}`)
    } catch (error) {
      if (!(error instanceof Error && "code" in error && error.code === "ENOENT")) throw error
    }
  }

  private rendersDir(id: string): string {
    return join(this.dir, "renders", id)
  }

  /** Where the render of record `seq` is staged (writes) or moved aside to (deletes). */
  stagedPath(id: string, seq: number): string {
    return join(this.rendersDir(id), `${String(seq).padStart(8, "0")}.staged`)
  }

  async renders(id: string): Promise<RenderRecord[]> {
    const dir = this.rendersDir(id)
    const names = await readdir(dir).catch((error: unknown) => {
      if (error instanceof Error && "code" in error && error.code === "ENOENT") return [] as string[]
      throw error
    })
    const records: RenderRecord[] = []
    for (const name of names) {
      if (!name.endsWith(".json") || name.startsWith(TEMP_MARK)) continue
      records.push(await readJson<RenderRecord>(join(dir, name), null as never))
    }
    return records.sort((a, b) => a.seq - b.seq)
  }

  appendRender(id: string, record: RenderRecord): Promise<void> {
    return writeJson(join(this.rendersDir(id), `${String(record.seq).padStart(8, "0")}.json`), record)
  }

  renderLanded(id: string, record: RenderRecord): boolean {
    const staged = existsSync(this.stagedPath(id, record.seq))
    return record.text === null ? staged : !staged
  }

  /** Drops every cycle's render journal except `keep` (the cycle still in flight, if any). */
  async clearRenders(keep: string | null): Promise<void> {
    const root = join(this.dir, "renders")
    const names = await readdir(root).catch(() => [] as string[])
    for (const name of names) if (name !== keep) await rm(join(root, name), { recursive: true, force: true })
  }

  putIncoming(record: IncomingRecord): Promise<void> {
    return writeJson(this.incomingPath(record.entry.seq), record)
  }

  async incoming(): Promise<IncomingRecord[]> {
    const dir = join(this.dir, "incoming")
    const names = await readdir(dir).catch((error: unknown) => {
      if (error instanceof Error && "code" in error && error.code === "ENOENT") return [] as string[]
      throw error
    })
    const records: IncomingRecord[] = []
    for (const name of names) {
      if (!name.endsWith(".json") || name.startsWith(TEMP_MARK)) continue
      records.push(await readJson<IncomingRecord>(join(dir, name), null as never))
    }
    return records.sort((a, b) => a.entry.seq - b.entry.seq)
  }

  dropIncoming(seq: number): Promise<void> {
    return removeAtomic(this.incomingPath(seq))
  }

  /** Applied batch ids with the seq and digest they were applied at (at-most-once apply). */
  applied(): Promise<Record<string, { readonly seq: number; readonly digest: string }>> {
    return readJson(join(this.dir, "applied.json"), {})
  }

  async recordApplied(entries: readonly PulledEntry[]): Promise<void> {
    const index = { ...(await this.applied()) }
    for (const e of entries) if (e.batchId !== null) index[e.batchId] = { seq: e.seq, digest: e.digest }
    await writeJson(join(this.dir, "applied.json"), index)
  }

  pending(): Promise<PendingOps> {
    return this.outbox.read()
  }

  setPending(pending: PendingOps): Promise<void> {
    return this.outbox.write(pending)
  }

  private incomingPath(seq: number): string {
    return join(this.dir, "incoming", `${String(seq).padStart(12, "0")}.json`)
  }
}

export const toBase64 = (bytes: Uint8Array): string => Buffer.from(bytes).toString("base64")
export const fromBase64 = (text: string): Uint8Array => new Uint8Array(Buffer.from(text, "base64"))
