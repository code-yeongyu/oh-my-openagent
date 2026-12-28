import type { HelperCall, HelperLease, HelperReply } from "./client"
import {
  ACL_DENIAL_MESSAGE,
  type DarwinReadDeps,
  HelperReadError,
  readThroughHelper,
  type ReadResult,
} from "./darwin-read"
import { dedicatedStoreRefusal } from "./dedicated-store"
import { migrate } from "./migration"
import { deleteOldSlots, namesFromRead, OLD_SLOT_COUNT, oldSlotsOf, runRecovery } from "./recovery"

export type WriteIntent = "fresh-sign-in" | "update"

export type DarwinStoreDeps = DarwinReadDeps & {
  /** Today's overwrite of an item another identity owns (silent, m5): keeps that item's access list. */
  readonly ownOverwrite: (value: string) => Promise<void>
  /** Today's delete of `<A>` by this process's identity (may prompt, v9 3.1); `<A>.old` silently. */
  readonly ownDelete: (name: string) => Promise<boolean>
  /** One notice per process for a failed migration (v9 3.3: it never fails the section). */
  readonly notice: (message: string) => void
}

export type LockedDarwinStore = {
  readonly recover: () => Promise<void>
  readonly read: () => Promise<string | null>
  readonly settle: () => Promise<void>
  /** `beforeRetire` runs once, just before row 8b moves an unreadable item aside (the session reports that discard). */
  readonly write: (value: string, intent: WriteIntent, beforeRetire?: () => Promise<void>) => Promise<void>
  readonly clear: () => Promise<void>
}

/** RULING-73: every retired slot holds a copy nothing here can remove; the user must delete them once. */
export class HelperOldSlotsFull extends Error {}

/** Neither the helper nor this process may delete `<A>`: another program owns the item's access list (#13757). */
export class HelperItemNotOwned extends Error {}

/** The helper's delete of `<A>` was refused while the keychain was not locked; `status` is the helper's OSStatus. */
export class HelperDeleteRefused extends Error {
  constructor(readonly status: number | undefined) {
    super(`The keychain helper's delete of the sign-in was refused${status === undefined ? "" : ` (${status})`}.`)
  }
}

const ALL_OLD_SLOTS = Array.from({ length: OLD_SLOT_COUNT }, (_, slot) => slot)

const OLD_SLOTS_FULL_MESSAGE =
  'The macOS keychain holds 8 earlier OmO sign-ins that cannot be removed automatically. Open Keychain Access, delete the items whose account name ends in ".old" or ".old.1" to ".old.7" for OmO, then sign in again.'

const NOT_OWNED_MESSAGE =
  'The OmO sign-in in the macOS keychain (item "omo-cli") is owned by a different program, and macOS does not let this one remove it. Open Keychain Access, delete the "omo-cli" item for OmO, then try again.'

const DEDICATED_NOT_OWNED_MESSAGE =
  'The OmO sign-in in OmO\'s own keychain (item "omo-cli") is owned by a different program, so omo cannot remove it. Run "omo account store disable --discard", then sign in again.'

const failed = (reply: HelperReply, verb: string) => {
  const dedicated = dedicatedStoreRefusal(reply)
  if (dedicated !== null) return new HelperReadError("dedicated", dedicated)
  return new HelperReadError(
    reply.error === "locked" ? "locked" : reply.error === "acl" ? "acl" : "store",
    reply.error === "acl"
      ? ACL_DENIAL_MESSAGE
      : `The keychain helper could not ${verb} the sign-in (${reply.error ?? "no answer"}).`,
  )
}

/**
 * The session-lock view (design 3.3, 3.4, 3.6): every helper mutation is handed the lease; reads never prompt (an
 * approval comes from `prepare()` before the lock); recovery runs at the start of every section, migration only from
 * `accessToken()`'s section via `settle()`.
 */
export function lockedDarwinStore(deps: DarwinStoreDeps, lease: HelperLease): LockedDarwinStore {
  const helper = (call: HelperCall) => deps.access.call(call, lease)
  const deleteOwnOld = (name: string) => deps.ownDelete(name)
  let lastRead: Extract<ReadResult, { kind: "value" }> | null = null

  const read = async () => {
    const result = await readThroughHelper(deps, false)
    lastRead = result.kind === "value" ? result : null
    return result.kind === "value" ? result.value : null
  }

  return {
    async recover() {
      const reply = await deps.access.call({ verb: "read", account: deps.account })
      if (reply.error === undefined) await runRecovery(deps.account, namesFromRead(reply), helper, deleteOwnOld)
    },
    read,
    async settle() {
      if (lastRead === null) return
      const outcome = await migrate(deps.account, lastRead.value, lastRead.source, helper, deleteOwnOld)
      if (outcome.kind === "skipped" && outcome.reason === "old-slots-full")
        deps.notice(`omo: ${OLD_SLOTS_FULL_MESSAGE}`)
      if (outcome.kind === "failed")
        deps.notice(
          `omo: the macOS keychain item could not be moved to OmO's keychain helper (${outcome.step}); it keeps working as before.`,
        )
    },
    async write(value, intent, beforeRetire) {
      const state = await deps.access.call({ verb: "read", account: deps.account })
      if (state.error !== undefined) throw failed(state, "check")
      if (state.owned === false) {
        // Row 8b applies only to an item nobody here can read: not one this process read, not one its own identity reads
        // silently, and not one a still-valid approval in this process covers.
        const approved =
          state.cdat !== undefined &&
          state.mdat !== undefined &&
          deps.cache.consume({ cdat: state.cdat, mdat: state.mdat }) !== null
        const readable =
          lastRead !== null || approved || (await deps.ownSilentGet().catch(() => undefined)) !== undefined
        if (readable || intent !== "fresh-sign-in") {
          await deps.ownOverwrite(value)
          if (lastRead?.source === "approved")
            await deps.cache.afterOwnWrite(value, async () => {
              const after = await deps.access.call({ verb: "read", account: deps.account })
              return after.cdat === undefined || after.mdat === undefined
                ? null
                : { cdat: after.cdat, mdat: after.mdat }
            })
          return
        }
        // A completed, user-initiated sign-in over an item nobody here can read (row 8b, ruled 2026-10-28): move the old
        // item aside by rename (no approval needed, m10) so the fresh sign-in gets an item this machine can read.
        await beforeRetire?.()
        const retired = await helper({ verb: "retire", account: deps.account })
        if (retired.reason === "old-slots-full" || (retired.ok === true && retired.skipped === true))
          throw new HelperOldSlotsFull(OLD_SLOTS_FULL_MESSAGE)
        if (retired.ok !== true) throw failed(retired, "replace")
      }
      const written = await helper({ verb: "write", account: deps.account, value })
      if (written.ok !== true) throw failed(written, "save")
      lastRead = { kind: "value", value, source: "owned", reply: written }
    },
    async clear() {
      const removed = await helper({ verb: "remove", account: deps.account })
      if (removed.error === "not-owned")
        await deps.ownDelete(deps.account).catch((error: unknown) => {
          if (error instanceof HelperReadError && error.failure === "dedicated")
            throw new HelperReadError("dedicated", DEDICATED_NOT_OWNED_MESSAGE)
          throw new HelperItemNotOwned(NOT_OWNED_MESSAGE, { cause: error })
        })
      else if (removed.error === "store" && dedicatedStoreRefusal(removed) === null)
        throw new HelperDeleteRefused(removed.status)
      else if (removed.ok !== true) throw failed(removed, "remove")
      await helper({ verb: "remove", account: `${deps.account}.staging` })
      // The slots a read reports; when that read fails (a staging item another identity owns, a locked keychain), every
      // slot is attempted, so a failed read never leaves retired copies behind silently.
      const present = await helper({ verb: "read", account: deps.account })
      const slots = present.error === undefined ? oldSlotsOf(present) : ALL_OLD_SLOTS
      await deleteOldSlots(deps.account, slots, helper, deleteOwnOld)
      lastRead = null
    },
  }
}
