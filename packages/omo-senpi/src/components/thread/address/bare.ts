import { devicesSilent, THREAD_ID_SHAPE } from "@oh-my-opencode/thread-address-core"
import { fuzzyContenders, type ThreadAddressEntry } from "../addressing"
import { threadToolFailure, type ThreadToolFailure } from "../errors"
import { relayAddressEntry } from "../remote/address-book"
import type { RemoteSessionRow, RemoteThreadSurface } from "../remote/ports"
import { holderTarget } from "./holder"
import type { Account, AccountRead } from "./account"
import { ladder, type LadderResult } from "./ladder"
import { probeAcross } from "./probe"
import { asRefusal, toolRefusal, withAddresses, type ThreadRefusal } from "./refusals"
import type { Found, ResolveContext, ResolveOptions } from "./types"

/** An account read, or the error it threw (a listing that could not be reached). */
export type AccountAttempt = AccountRead | { readonly kind: "failed"; readonly error: unknown }

type Book = {
  readonly entries: readonly ThreadAddressEntry[]
  readonly account?: Account
  /** A configured relay's connection failure or plan refusal; absent remote setup contributes no entries. */
  readonly unavailable?: ThreadToolFailure
  /** The alias named a holder the account cannot reach right now (device_offline / not_found): answered as is. */
  readonly aliasFailure?: ThreadToolFailure
}

/**
 * A listing row as an address entry. A row that publishes no thread id is addressed by its listing key alone, so the key
 * is its session id (the ladder's session-id step); remote/address-book.ts relayAddressEntry gives it none.
 */
export function listedEntry(row: RemoteSessionRow, aliases?: readonly string[]): ThreadAddressEntry {
  const entry = relayAddressEntry(row, aliases)
  return entry.thread_id === "" && row.session_id !== "" ? { ...entry, session_ids: [row.session_id] } : entry
}

export const deviceNameOf =
  (account: Account | undefined) =>
  (device: string): string | undefined =>
    account?.devices.find((row) => row.device === device)?.label

/**
 * The account's threads on OTHER devices as address entries, plus the holder of `text` when it is an account alias (the
 * registry resolves one alias at a time). A holder on this device becomes a local entry carrying the alias; a holder
 * elsewhere is its listing row on that device.
 */
async function accountBook(remote: RemoteThreadSurface, text: string, read: AccountAttempt): Promise<Book> {
  if (read.kind === "failed")
    return {
      entries: [],
      unavailable: threadToolFailure(
        "device_unavailable",
        "The account's session listing could not be reached.",
        "Retry when the device service is reachable.",
        { reason: read.error instanceof Error ? read.error.message : String(read.error) },
      ),
    }
  if (read.kind === "none") return { entries: [] }
  if (read.kind === "unavailable") return { entries: [], unavailable: read.error }
  const account = read.account
  const entries = account.rows.filter((row) => row.device !== account.here).map((row) => listedEntry(row))
  const book = { entries, account }
  if (remote.aliases === undefined) return book
  const alias = await remote.aliases.resolve(text).catch(() => undefined)
  if (alias === undefined || alias.kind === "error") return book
  const holder = await holderTarget(remote, alias.value, account.here, account.rows, account.roster)
  if (!("where" in holder)) return { ...book, aliasFailure: holder.error }
  if (holder.where === "here")
    return {
      ...book,
      entries: [
        ...entries,
        {
          thread_id: holder.session_id,
          name: text,
          status: "live",
          cwd: "",
          created_at: "",
          updated_at: null,
          aliases: [text],
        },
      ],
    }
  if (holder.where !== "remote") return book
  const row = holder.row
  return {
    ...book,
    entries: [...entries.filter((entry) => entry.transport?.row !== row), listedEntry(row, [text])],
  }
}

/**
 * The refusal when one thread id is held on more than one device and nothing decides which holder is meant: one
 * candidate per device, this device's entry under `here`.
 */
export function holdersRefusal(
  thread: string,
  holders: readonly ThreadAddressEntry[],
  account: Account,
  message: string,
): ThreadRefusal {
  const byDevice = new Map(holders.map((entry) => [entry.transport?.row.device ?? "here", entry] as const))
  return withAddresses(
    {
      kind: "error",
      ...threadToolFailure(
        "ambiguous_target",
        message,
        "Address the session on one device with <device>/<session id>.",
      ),
      candidates: [...byDevice].map(([device, entry]) => ({
        thread,
        name: entry.name,
        cwd: entry.cwd,
        preview: entry.preview ?? "",
        updatedAt: entry.updated_at,
        state: entry.status,
        device,
      })),
    },
    account.here,
    deviceNameOf(account),
  )
}

const found = (hit: Extract<LadderResult, { readonly kind: "ok" }>, allScope: boolean | undefined): Found => ({
  ...hit,
  all_scope: hit.resolution === "alias" || hit.entry.transport !== undefined ? true : allScope,
})

/**
 * A bare address over this device's book and the account's (decision 0027: one resolver). A local id hit on a session an
 * engine here runs never reads the account; a hit on a session file alone does (`fileHere`, #15246). A configured relay's failure, plan refusal or alias holder's typed failure answers before not_found; a thread
 * id nothing lists gets the per-device probe; a miss while a device did not answer this listing round is
 * device_unavailable naming it (the remembered device when the memory has one), never not_found. No relay set up: a local
 * miss stays a local not_found.
 */
export async function resolveBare(
  ctx: ResolveContext,
  text: string,
  opts: ResolveOptions,
  read: () => Promise<AccountAttempt>,
): Promise<{ readonly result: Found | ThreadRefusal; readonly account?: Account }> {
  if (opts.match === "fuzzy" && opts.all_scope !== true && ctx.callerWorkspaceRoot.trim() === "")
    return {
      result: asRefusal(
        threadToolFailure(
          "caller_context_missing",
          "Scoping a fuzzy handoff needs the caller's workspace root, which this call did not provide.",
          "Set all_scope to search every workspace, or hand off from a session that knows its workspace.",
        ),
      ),
    }
  const here = ladder(ctx, ctx.local, text, opts)
  const exactHere =
    here.kind === "ok" && here.resolution !== "alias" && here.resolution !== "name" && here.resolution !== "id_prefix"
  // Only a session an engine here runs answers an exact id without the account: a session file alone may be a stale copy
  // of a session another device now holds (#15246).
  if (here.kind === "ok" && (ctx.remote === undefined || (exactHere && here.entry.status === "live")))
    return { result: found(here, opts.all_scope) }
  if (ctx.remote === undefined)
    return { result: here.kind === "ok" ? found(here, opts.all_scope) : withAddresses(here, null, () => undefined) }
  const book = await accountBook(ctx.remote, text, await read())
  const account = book.account
  if (here.kind === "ok" && exactHere) return { result: fileHere(ctx, here, text, opts, book), account }
  if (book.entries.length === 0 && here.kind === "ok") return { result: found(here, opts.all_scope), account }
  // An ended session on another device is resumable: the exact ladder sees every row; fuzzy ranks only the ended rows
  // that can contend, so a large account's history cannot push a unique match over the 500-candidate cap.
  const all = [...ctx.local, ...book.entries]
  const ranked =
    opts.match === "fuzzy"
      ? [
          ...ctx.local,
          ...book.entries.filter((entry) => entry.status === "live"),
          ...fuzzyContenders(
            book.entries.filter((entry) => entry.status !== "live"),
            text,
          ),
        ]
      : all
  const across = ladder(ctx, all, text, opts, ranked)
  if (across.kind === "ok") return { result: found(across, opts.all_scope), account }
  if (book.aliasFailure !== undefined) return { result: asRefusal(book.aliasFailure), account }
  const missedHere = here.kind === "error" && here.code === "not_found"
  if (book.unavailable !== undefined && missedHere) return { result: asRefusal(book.unavailable), account }
  if (opts.probe === true && across.code === "not_found" && THREAD_ID_SHAPE.test(text)) {
    const looked = await probeAcross(ctx.remote, text, account?.roster, account?.here ?? null)
    if (looked !== undefined) return { result: looked, account }
  }
  const silent = account === undefined || !missedHere || across.code !== "not_found" ? [] : silentDevices(account, text)
  if (account !== undefined && silent.length > 0)
    return {
      result: toolRefusal(
        devicesSilent(
          "listing_incomplete",
          silent.map((id) => ({ id, name: deviceNameOf(account)(id) ?? id })),
        ),
      ),
      account,
    }
  return { result: withAddresses(across, account?.here ?? null, deviceNameOf(account)), account }
}

/**
 * An exact id that this device holds only as a session file (#15246): the account decides. A session another device holds
 * live is the target; held elsewhere with no single live holder, the id is ambiguous; known only here, the file answers.
 * A listing that could not be read, or that a device missed, refuses: the copy here may be stale. A plan with no relay
 * (#16579) reaches no other device, so no holder elsewhere can be the target and the file answers.
 */
function fileHere(
  ctx: ResolveContext,
  here: Extract<LadderResult, { readonly kind: "ok" }>,
  text: string,
  opts: ResolveOptions,
  book: Book,
): Found | ThreadRefusal {
  if (book.unavailable?.code === "relay_requires_paid_plan") return found(here, opts.all_scope)
  if (book.unavailable !== undefined) return asRefusal(book.unavailable)
  const account = book.account
  if (account === undefined) return found(here, opts.all_scope)
  const thread = here.entry.thread_id
  const elsewhere = book.entries.filter((entry) => entry.thread_id === thread)
  if (elsewhere.length === 0) {
    const silent = silentDevices(account, text)
    if (silent.length > 0)
      return toolRefusal(
        devicesSilent(
          "listing_incomplete",
          silent.map((id) => ({ id, name: deviceNameOf(account)(id) ?? id })),
        ),
      )
    // #15277: the listing names no holder, but a device that did not list in full this round held the id before (its
    // rows left the listing cache, or it left the roster). The copy here may be stale: name both, pick neither.
    const gone = account.lastHolder(thread)
    if (gone === undefined) return found(here, opts.all_scope)
    const refusal = holdersRefusal(
      thread,
      [here.entry, listedEntry({ ...gone, source: "cache" })],
      account,
      `Session ${thread} is only a session file on this device, and device ${deviceNameOf(account)(gone.device) ?? gone.device} held it when it last listed it; that device is not listing in full now, so the copy here may be stale and none was picked.`,
    )
    return { ...refusal, details: { ...refusal.details, reason: "holder_unlisted", holder: gone.device } }
  }
  const approvedHere = opts.file_here === "local"
  const live = approvedHere ? [] : elsewhere.filter((entry) => entry.status === "live")
  const holder = live.length === 1 ? ladder(ctx, live, text, opts) : undefined
  if (holder?.kind === "ok") return found(holder, opts.all_scope)
  const refusal = holdersRefusal(
    thread,
    [here.entry, ...elsewhere],
    account,
    approvedHere
      ? `Session ${thread} has a session file on this device and is held on another device; a call approved for this device does not reach the other one, so none was picked.`
      : `Session ${thread} is only a session file on this device and is held on another device, and no single running holder decides which one is meant; none was picked.`,
  )
  const reason = approvedHere ? "approved_for_this_device" : "session_file_without_engine"
  return { ...refusal, details: { ...refusal.details, reason } }
}

/** The devices a miss cannot rule out: the one an earlier round listed `text` on, else every device this round missed. */
function silentDevices(account: Account, text: string): readonly string[] {
  const remembered = account.missedHolder(text)
  if (remembered !== undefined) return [remembered]
  return [...new Set(account.incomplete)].filter(
    (device) => device !== account.here && account.listingOf(device) === "incomplete",
  )
}
