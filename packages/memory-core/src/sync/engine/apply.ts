// The locked half of a cycle (sync-design §5), after local-capture.ts journaled this device's edits:
// apply verified batches in seq order, then drive the cycle record
// merged -> rendered -> committed -> checkpointed. `advance` is the same code path for a fresh
// cycle and for one resumed after a crash, so each stage is reached exactly once.
//
// Crash-resume protocol for the render (stage merged), with the invariants it keeps:
//  1. Render records in renders/<cycle id>/ are append-only until the cycle ends (never rewritten).
//  2. A record exists only after its staged render file is durable.
//  3. A staged file is moved into place only after the record that describes it is durable.
//  4. For the latest record of a key, its staged file is absent iff that render landed (a delete
//     is the inverse: the working file is moved to the staged path).
//  5. A key's baseline is set to a recorded render (text, frontier) only when that render landed
//     and the item doc is still at that frontier; once a capture moved past it, it stays.
//  6. Replaying advance from any durable state, any number of times, renders each key at most once
//     per (key, frontier) and leaves the same working tree, docs and pending ops.
//  7. A render record carries the on-disk spelling it landed at, so staging after a crash uses the
//     spelling HEAD tracks even when the file is already gone (a delete that landed, #12158 item 2).
// A person's edit made after a crash is therefore captured against exactly the text it was made
// on: the landed render (inv. 5), or the old baseline when the render never landed.

import { createHash, randomBytes } from "node:crypto"
import { existsSync, mkdir, rename } from "../../fs/resilient"
import { dirname, join } from "node:path"

import { syncJournalDirectory } from "../../journal/fsync"
import { isSyncItemKey } from "../item"
import { removeAtomic, writeAtomic } from "./atomic"
import type { EngineDeps } from "./engine-deps"
import { dischargeOwed, oweRender } from "./held"
import { acceptedItems, acceptedKeys, rejectItem } from "./item-keys"
import { type CycleRecord, fromBase64, type RenderRecord, type SyncJournal } from "./journal"
import { fsRefusal, prepareLanding, readWorking } from "./landing"
import { adoptLegacyRenders } from "./legacy-cycle"
import { type ItemPaths, itemPathsOnDisk, landingPath } from "./working-tree"
import { yieldToEventLoop } from "./yield"

export interface Applied {
  readonly batches: number
  /** Distinct memories the cycle rendered. */
  readonly memories: number
}

const textHash = (text: string | null): string =>
  createHash("sha256")
    .update(text === null ? "\u0000absent" : `t:${text}`)
    .digest("hex")

/** Who a cycle's commit names: its batches' authors and, for owed renders, the peers whose edit lands. */
const cyclePrincipals = (cycle: CycleRecord): string[] =>
  [...new Set([...cycle.batches.map((b) => b.author), ...(cycle.owedPrincipals ?? [])])].sort()

const latestByKey = (records: readonly RenderRecord[]): Map<string, RenderRecord> => {
  const latest = new Map<string, RenderRecord>()
  for (const record of records) latest.set(record.key, record)
  return latest
}

/** Invariant 5: a landed render becomes the baseline only while the doc is still at its frontier. */
export async function adoptLandedRenders(
  deps: EngineDeps,
  journal: SyncJournal,
  cycle: CycleRecord,
  paths: ItemPaths,
): Promise<void> {
  const latest = latestByKey(await journal.renders(cycle.id))
  for (const record of latest.values()) {
    // A record an older build wrote for a key the grammar refuses must not revive that key's baseline.
    if (isSyncItemKey(record.key) !== null) continue
    if (!journal.renderLanded(cycle.id, record)) continue
    if ((await deps.store.version(record.key)) !== record.frontier) continue
    await deps.store.markMaterialized(record.key, record.text)
  }
  // A leaf this device refuses to read (a symlink, a FIFO, a socket) holds no legacy render: not adoptable.
  await adoptLegacyRenders(deps, cycle, new Set(latest.keys()), (key) =>
    readWorking(deps.repo.root, landingPath(paths, key) ?? key).catch((error: unknown) => {
      if (fsRefusal(error) === null) throw error
      return undefined
    }),
  )
}

/** `held`: keys capture held back this cycle, whose working files must not be rendered over. */
export async function applyVerified(
  deps: EngineDeps,
  journal: SyncJournal,
  held: ReadonlySet<string> = new Set(),
  onProgress?: (completed: number, total: number) => void,
): Promise<Applied> {
  const resumed = (await journal.state()).cycle
  if (resumed !== null) {
    await advance(deps, journal, resumed, held, onProgress)
    return { batches: 0, memories: resumed.keys.length }
  }
  const records = (await journal.incoming()).filter((r) => r.stage === "verified")
  // A file that owed a peer's edit while it was held gets it once the hold ends (#12284 review H1): in
  // the cycle that applies new batches or, when there are none, in a render-only cycle.
  const owed = (await journal.state()).owed.filter((o) => !held.has(o.key) && isSyncItemKey(o.key) === null)
  if (records.length === 0 && owed.length === 0) return { batches: 0, memories: 0 }
  // A cycle that ended in a crash right after clearing its record leaves its renders behind.
  await journal.clearRenders(null)
  const keys = new Set<string>(owed.map((o) => o.key))
  for (const record of records) {
    // Re-checked on read-back: a record journaled by an older build may carry any key.
    const items = (await acceptedItems(deps, journal, "apply", record.items)).map((i) => ({
      key: i.key,
      ops: fromBase64(i.ops),
    }))
    if (record.snapshot) await deps.store.applySnapshot({ items })
    else
      for (const item of items) {
        await deps.store.apply(item.key, item.ops)
        await yieldToEventLoop()
      }
    for (const item of items) keys.add(item.key)
  }
  await deps.store.persist()
  const state = await journal.state()
  const last = records.at(-1)?.entry.seq ?? state.applied
  const cycle: CycleRecord = {
    id: randomBytes(8).toString("hex"),
    stage: "merged",
    first: state.applied + 1,
    last,
    batches: records.map((r) => r.entry),
    keys: [...keys].sort(),
    treeId: null,
    ...(owed.length === 0 ? {} : { owedPrincipals: [...new Set(owed.flatMap((o) => o.principals))].sort() }),
  }
  await journal.updateState({ cycle })
  deps.fault?.("merged")
  await advance(deps, journal, cycle, held, onProgress)
  return { batches: records.filter((r) => !r.snapshot).length, memories: keys.size }
}

/** Move a staged render into place (or the working file aside, for a delete), durably. */
async function land(
  journal: SyncJournal,
  root: string,
  cycleId: string,
  record: RenderRecord,
  path: string,
): Promise<void> {
  const target = join(root, path)
  const staged = journal.stagedPath(cycleId, record.seq)
  if (record.text === null) {
    if (existsSync(target)) await rename(target, staged)
    else await writeAtomic(staged, "")
    await syncJournalDirectory(dirname(target))
    await syncJournalDirectory(dirname(staged))
    return
  }
  await mkdir(dirname(target), { recursive: true })
  await rename(staged, target)
  await syncJournalDirectory(dirname(target))
  // Invariant 4 reads the staged file's absence, so that side of the rename must be durable too.
  await syncJournalDirectory(dirname(staged))
}

export async function advance(
  deps: EngineDeps,
  journal: SyncJournal,
  start: CycleRecord,
  held: ReadonlySet<string> = new Set(),
  onProgress?: (completed: number, total: number) => void,
): Promise<void> {
  let cycle = start
  // A cycle an older build journaled may list a key the grammar refuses; it is dropped durably
  // before any stage runs, so every replay sees the same key set (invariant 6).
  const keys = await acceptedKeys(deps, journal, "apply", start.keys)
  if (keys.length !== start.keys.length) {
    cycle = { ...start, keys }
    await journal.updateState({ cycle })
  }
  // Each key is read, rendered, landed and staged at its file's on-disk spelling (a new file at the
  // key's own), resolved once here from the tree as it stands when the cycle (re)starts.
  const paths = await itemPathsOnDisk(deps.repo.root)
  // The path staging must use for a key: the spelling its latest render landed at, else the fresh
  // tree resolution. The recorded spelling wins because a delete that already landed leaves no
  // file for the tree to resolve (inv. 7); a record without one falls back to the fresh resolution.
  // A recorded spelling is used only when it is a spelling of its own key (keys are the NFC form of a
  // path, working-tree.ts): the journal is read back from disk, and anything else is never a pathspec.
  const stagedPath = (rendered: ReadonlyMap<string, RenderRecord>, key: string): string => {
    const recorded = rendered.get(key)?.path
    if (recorded !== undefined && recorded.normalize("NFC") === key) return recorded
    return landingPath(paths, key) ?? key
  }
  const save = async (next: CycleRecord, point: "rendered" | "committed" | "checkpointed") => {
    cycle = next
    // Every key the cycle rendered no longer owes a render (#12284 review H1); same write as the checkpoint.
    await journal.updateState(
      point === "checkpointed"
        ? { cycle, applied: cycle.last, owed: dischargeOwed((await journal.state()).owed, cycle.keys) }
        : { cycle },
    )
    deps.fault?.(point)
  }
  // Each key's latest render record, which carries the spelling staging uses (inv. 7).
  let rendered: Map<string, RenderRecord> | undefined
  if (cycle.stage === "merged") {
    const records = await journal.renders(cycle.id)
    const latest = latestByKey(records)
    // Records are append-only and only this loop appends them, so the next seq is counted here,
    // never re-read from the journal per key: that read parses every earlier record (#12285).
    let seq = records.at(-1)?.seq ?? 0
    const renderTotal = cycle.keys.length
    let renderedCount = 0
    onProgress?.(0, renderTotal)
    for (const key of [...cycle.keys]) {
      if (renderedCount > 0) await yieldToEventLoop()
      renderedCount += 1
      onProgress?.(renderedCount, renderTotal)
      // A held key's file carries an edit capture could not take (#12284): rendering the doc over it
      // would erase that edit, so the key leaves the cycle and is owed this cycle's render instead, in
      // one write so no crash can leave it dropped and not owed (review H1).
      if (held.has(key)) {
        const owed = oweRender((await journal.state()).owed, key, cyclePrincipals(cycle))
        cycle = { ...cycle, keys: cycle.keys.filter((k) => k !== key) }
        await journal.updateState({ cycle, owed })
        deps.log?.(`sync.item.held side=render len=${Buffer.byteLength(key, "utf8")}`)
        continue
      }
      // Decided before any render record exists for the key, so a key this device cannot hold is
      // dropped from the cycle (durably) instead of failing it on every resume.
      const landing = await prepareLanding(deps.repo.root, landingPath(paths, key))
      if ("refused" in landing) {
        cycle = { ...cycle, keys: cycle.keys.filter((k) => k !== key) }
        await journal.updateState({ cycle, owed: dischargeOwed((await journal.state()).owed, [key]) })
        await rejectItem(deps, journal, "render", key, landing.refused)
        continue
      }
      const working = landing.working
      const frontier = await deps.store.version(key)
      const prior = latest.get(key)
      // Invariant 6: this (key, frontier) already rendered, landed and untouched.
      if (
        prior !== undefined &&
        prior.frontier === frontier &&
        journal.renderLanded(cycle.id, prior) &&
        textHash(working) === prior.hash
      )
        continue
      const text = deps.store.render(key, working)
      seq += 1
      const record: RenderRecord = { seq, key, frontier, hash: textHash(text), text, path: landing.path }
      // A crash at `staged` leaves a staged file with no record at this seq; it must not survive
      // into a delete record, where a present staged file means "landed" (invariant 4).
      await removeAtomic(journal.stagedPath(cycle.id, record.seq))
      if (text !== null) await writeAtomic(journal.stagedPath(cycle.id, record.seq), text)
      deps.fault?.("staged")
      await journal.appendRender(cycle.id, record)
      latest.set(key, record)
      deps.fault?.("render-intent")
      await land(journal, deps.repo.root, cycle.id, record, landing.path)
      deps.fault?.("render-key")
    }
    rendered = latest
    const treeId = await deps.repo.stageTree(cycle.keys.map((key) => stagedPath(latest, key)))
    await save({ ...cycle, stage: "rendered", treeId }, "rendered")
  }
  // Only a cycle resumed past `merged` reads its records here; the render loop above kept them in
  // memory, so a fresh cycle reads each record a bounded number of times (#12285).
  const recorded = rendered ?? latestByKey(await journal.renders(cycle.id))
  const onDisk = (keys: readonly string[]): string[] => keys.map((key) => stagedPath(recorded, key))
  if (cycle.stage === "rendered") {
    // A render-only cycle covers no new seq: its marker is its own id, so it never matches another commit's.
    const range = cycle.batches.length === 0 ? `render-${cycle.id}` : `${cycle.first}-${cycle.last}`
    const changed = (await deps.repo.stageTree(onDisk(cycle.keys))) !== (await deps.repo.headTree())
    if (changed && !(await deps.repo.hasSyncCommit(range))) {
      const principals = cyclePrincipals(cycle).join(", ")
      const count = cycle.keys.length
      await deps.repo.commit(
        onDisk(cycle.keys),
        `sync: ${count} memories updated\n\nSync-Seq: ${range}\nSync-Principals: ${principals}`,
      )
      deps.fault?.("git-commit")
    }
    await save({ ...cycle, stage: "committed" }, "committed")
  }
  if (cycle.stage === "committed") {
    await deps.repo.syncIndex(onDisk(cycle.keys))
    await adoptLandedRenders(deps, journal, cycle, paths)
    await deps.store.persist()
    await journal.recordApplied(cycle.batches)
    await save({ ...cycle, stage: "checkpointed" }, "checkpointed")
  }
  for (const batch of cycle.batches) await journal.dropIncoming(batch.seq)
  await journal.updateState({ cycle: null })
  await journal.clearRenders(null)
}
