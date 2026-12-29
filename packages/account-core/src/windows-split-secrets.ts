import { createHash } from "node:crypto"
import type { SecretApi } from "./keystore"

/** CRED_MAX_CREDENTIAL_BLOB_SIZE: Windows Credential Manager refuses a longer entry with error 1783 (#17817). */
export const WINDOWS_ENTRY_BYTES = 2560

/** Over 120 KB, far more than any sign-in. A store that answers for every name is reported instead of counted without end. */
const MAX_PARTS = 64

type Slot = "a" | "b"
type Manifest = { readonly omoSplit: 1; readonly slot: Slot; readonly count: number; readonly sha256: string }
type Key = { readonly service: string; readonly name: string }

const SLOTS = ["a", "b"] as const
const MOVED_READS = 5
const wrapped = new WeakMap<SecretApi, SecretApi>()

/**
 * Stores a value that is too long for one Windows entry in several. The parts are written to the slot not in use, then
 * the main entry is switched to them in a single write, so a crash leaves the old value or the new one, never a mix. A
 * value that fits stays one plain entry, which every older omo reads.
 */
export function splitWindowsSecrets(entries: SecretApi): SecretApi {
  const known = wrapped.get(entries)
  if (known !== undefined) return known

  const clearSlot = (key: Key, slot: Slot): Promise<boolean> => clearSlotOf(entries, key, slot)
  const join = async (key: Key, manifest: Manifest): Promise<string | null> => {
    const parts: string[] = []
    for (let index = 0; index < manifest.count; index += 1) {
      const value = await entries.get(part(key, manifest.slot, index))
      if (value === null) return null
      parts.push(value)
    }
    const value = Buffer.from(parts.join(""), "base64").toString("utf8")
    return digest(value) === manifest.sha256 ? value : null
  }

  const split: SecretApi = {
    async get(key) {
      let main = await entries.get(key)
      for (let read = 0; read < MOVED_READS; read += 1) {
        const manifest = manifestOf(main)
        if (manifest === null) return main
        const value = await join(key, manifest)
        if (value !== null) return value
        // A writer may have switched the main entry and removed these parts in the meantime.
        const current = await entries.get(key)
        // Still the same entry: the parts are damaged. The caller finds no sign-in in this text and says so.
        if (current === main) return main
        main = current
      }
      throw new Error("The stored sign-in kept changing while it was read.")
    },
    async set({ value, ...key }) {
      if (Buffer.byteLength(value) <= WINDOWS_ENTRY_BYTES) {
        await entries.set({ ...key, value })
        return removeUnused(key, undefined)
      }
      const encoded = Buffer.from(value).toString("base64")
      const count = Math.ceil(encoded.length / WINDOWS_ENTRY_BYTES)
      if (count > MAX_PARTS) throw new Error("The sign-in is too long for the credential store.")
      await entries.set({ ...writing(key), value: String(Date.now()) })
      const slot = await freeSlot(key, manifestOf(await entries.get(key))?.slot)
      await clearSlot(key, slot)
      for (let index = 0; index < count; index += 1) {
        const start = index * WINDOWS_ENTRY_BYTES
        await entries.set({ ...part(key, slot, index), value: encoded.slice(start, start + WINDOWS_ENTRY_BYTES) })
      }
      const manifest: Manifest = { omoSplit: 1, slot, count, sha256: digest(value) }
      await entries.set({ ...key, value: JSON.stringify(manifest) })
      return removeUnused(key, slot)
    },
    async delete(key) {
      const deleted = await entries.delete(key)
      // Remove every part of a split credential on sign-out; a failed removal is the caller's to report.
      for (const slot of SLOTS) await clearSlot(key, slot)
      await entries.delete(writing(key))
      return deleted
    },
  }
  // An empty slot, if there is one: a clean-up by an omo that holds another lock may be emptying the other.
  const freeSlot = async (key: Key, named: Slot | undefined): Promise<Slot> => {
    const free = SLOTS.filter((slot) => slot !== named)
    for (const slot of free) if ((await entries.get(part(key, slot, 0))) === null) return slot
    return free[0] ?? "a"
  }
  const removeUnused = async (key: Key, inUse: Slot | undefined): Promise<void> => {
    try {
      for (const slot of SLOTS) if (slot !== inUse) await clearSlot(key, slot)
      await entries.delete(writing(key))
    } catch {
      // The new value is already stored, so this write succeeded. The next write or a sign-out removes the rest.
    }
  }
  wrapped.set(entries, split)
  return split
}

/**
 * Removes the parts that the main entry does not name. A write puts its parts in place before the main entry that names
 * them, so `underLock` must be the lock that every writer of this omo home holds. An omo with another home (OMO_HOME)
 * shares these entries but not that lock: while it writes, its `writing` entry stops the clean-up.
 */
export async function removeUnnamedParts(
  entries: SecretApi,
  key: Key,
  underLock: (action: () => Promise<void>) => Promise<void>,
): Promise<void> {
  /** The slot in use, and whether a cut-off write left its note; null while a write is going on. */
  const settled = async (): Promise<{ readonly named: Slot | undefined; readonly note: boolean } | null> => {
    const since = await entries.get(writing(key))
    if (since !== null && Date.now() - Number(since) < WRITE_MS) return null
    // Read last: a write that has ended since the note was read is named here.
    return { named: manifestOf(await entries.get(key))?.slot, note: since !== null }
  }
  /** The slots to empty; null when there is nothing to tidy up, or a write is going on. */
  const unnamed = async (): Promise<Slot[] | null> => {
    const found: Slot[] = []
    for (const slot of SLOTS) if ((await entries.get(part(key, slot, 0))) !== null) found.push(slot)
    const state = await settled()
    if (state === null) return null
    const slots = found.filter((slot) => slot !== state.named)
    return slots.length === 0 && !state.note ? null : slots
  }
  // The usual start finds none and takes no lock.
  if ((await unnamed()) === null) return
  await underLock(async () => {
    const slots = await unnamed()
    if (slots === null) return
    for (const slot of slots) {
      // An omo with another home may have begun or ended a write into this slot since.
      const free = async () => {
        const state = await settled()
        return state !== null && state.named !== slot
      }
      if (!(await clearSlotOf(entries, key, slot, free))) return
    }
    if ((await settled()) !== null) await entries.delete(writing(key))
  })
}

/** Far longer than any write takes; an entry older than this was left by one that was cut off. */
const WRITE_MS = 10 * 60_000
const writing = (key: Key): Key => ({ ...key, name: `${key.name}.writing` })
const part = (key: Key, slot: Slot, index: number): Key => ({ ...key, name: `${key.name}.${slot}.${index}` })

// Parts are written from the first and removed from the last, so whatever an interruption leaves starts at 0. Asks
// `free` before every removal, and answers false when it stopped for that.
async function clearSlotOf(
  entries: SecretApi,
  key: Key,
  slot: Slot,
  free: () => Promise<boolean> = async () => true,
): Promise<boolean> {
  let count = 0
  while ((await entries.get(part(key, slot, count))) !== null) {
    count += 1
    if (count > MAX_PARTS) throw new Error("The credential store names more parts than a sign-in can have.")
  }
  while (count > 0) {
    if (!(await free())) return false
    await entries.delete(part(key, slot, --count))
  }
  return true
}

const digest = (value: string): string => createHash("sha256").update(value).digest("hex")

function manifestOf(main: string | null): Manifest | null {
  if (main === null || !main.startsWith('{"omoSplit":1,')) return null
  try {
    const { slot, count, sha256 } = JSON.parse(main) as Partial<Manifest>
    if ((slot !== "a" && slot !== "b") || typeof sha256 !== "string") return null
    if (count === undefined || !Number.isSafeInteger(count) || count < 1 || count > MAX_PARTS) return null
    return { omoSplit: 1, slot, count, sha256 }
  } catch {
    return null
  }
}
