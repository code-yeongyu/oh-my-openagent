import {
  formatAddress,
  HERE,
  idShaped,
  noDevice,
  parseAddress,
  type DeviceRef,
} from "@oh-my-opencode/thread-address-core"
import { threadToolFailure } from "../errors"
import { relayAddressEntry } from "../remote/address-book"
import type { RemoteDevice, RemoteThreadSurface } from "../remote/ports"
import { remoteReady } from "../remote/remote-ops"
import { accountDevices, readAccount, readRoster, rosterAccount, type Account, type Ready } from "./account"
import { deviceNameOf, holdersRefusal, resolveBare, type AccountAttempt } from "./bare"
import { deviceRows, resolveAccountDevice } from "./device"
import { resolveOnDevice } from "./on-device"
import { pinned } from "./probe"
import { asRefusal, localRelayCause, toolRefusal, withAddresses, type ThreadRefusal } from "./refusals"
import type { Found, ResolveContext, ResolveOptions, Resolved } from "./types"

const failed = (error: unknown): AccountAttempt => ({ kind: "failed", error })

/**
 * Why a `<device>/<thread>` address that misses here could not be looked for on its device (#15691 review): the account
 * was not read because this caller has no device service, or because its relay is not set up (signed out, off, no
 * service installed). It is that cause, never a plain not_found that hides the device; only a bare address that misses
 * here stays this device's not_found.
 */
async function unreached(
  remote: RemoteThreadSurface | undefined,
  ready: () => Promise<Ready>,
  device: string,
): Promise<ThreadRefusal | undefined> {
  if (remote === undefined)
    return asRefusal(
      threadToolFailure(
        "device_service_unavailable",
        `The address names device ${device}, and this caller has no device service to reach another device through.`,
        "Address a thread on this device, or call from where this device's device service runs.",
        { reason: "no_device_service", device },
      ),
    )
  const status = await ready().catch(() => undefined)
  return status !== undefined && "kind" in status
    ? asRefusal({ ...status.error, details: { ...status.error.details, device } })
    : undefined
}

/** Reads the account at most once per resolution, whichever step asks first, on the resolution's one status round. */
function once(remote: RemoteThreadSurface, ready: () => Promise<Ready>): () => Promise<AccountAttempt> {
  let read: Promise<AccountAttempt> | undefined
  return () => (read ??= readAccount(remote, { ready: ready() }).catch(failed))
}

const refOf = (row: RemoteDevice | undefined, id: string, here: string | null): DeviceRef => ({
  id,
  name: row?.label ?? id,
  online: row?.online ?? true,
  here: id === here,
  listing: row === undefined || row.online ? "listed" : "offline",
})

/** The devices the online check reads: the account's roster when this resolution read one, else one device list. */
async function rosterFor(remote: RemoteThreadSurface, account: Account | undefined, device: string) {
  if (account?.roster !== undefined) return account.roster
  try {
    return (await accountDevices(remote.client)).devices
  } catch (error) {
    return asRefusal(
      threadToolFailure(
        "device_unavailable",
        "This device's device service could not list the account's devices.",
        "Retry when the device service is reachable.",
        { device, reason: error instanceof Error ? error.message : String(error) },
      ),
    )
  }
}

async function finish(
  ctx: ResolveContext,
  hit: Found | ThreadRefusal,
  account: Account | undefined,
  opts: ResolveOptions,
): Promise<Resolved | ThreadRefusal> {
  if (hit.kind === "error") return hit
  const row = hit.entry.transport?.row
  if (row === undefined || ctx.remote === undefined) {
    const self = account?.devices.find((device) => device.device === account.here)
    const device = account?.here == null ? null : refOf(self, account.here, account.here)
    return {
      kind: "ok",
      thread: hit.entry.thread_id,
      address: device === null ? hit.entry.thread_id : formatAddress(device.id, hit.entry.thread_id),
      device,
      where: { kind: "here", entry: hit.entry },
      entry: hit.entry,
      resolution: hit.resolution,
      all_scope: hit.all_scope,
    }
  }
  const roster =
    opts.need === "online" || account === undefined ? await rosterFor(ctx.remote, account, row.device) : account.roster
  if (roster !== undefined && "kind" in roster) return roster
  const listed = roster?.find((device) => device.device === row.device)
  if (opts.need === "online") {
    if (listed === undefined) return toolRefusal(noDevice(row.device, deviceRows(roster ?? [])))
    const online = resolveAccountDevice({ here: account?.here ?? null, devices: [listed] }, row.device, {
      online: true,
    })
    if (online.kind === "error") return online
  }
  const device = {
    ...refOf(listed, row.device, account?.here ?? null),
    ...(account === undefined ? {} : { listing: account.listingOf(row.device) }),
  }
  return {
    kind: "ok",
    thread: hit.entry.thread_id,
    address: formatAddress(row.device, hit.entry.thread_id === "" ? row.session_id : hit.entry.thread_id),
    device,
    where: { kind: "device", row },
    entry: hit.entry,
    resolution: hit.resolution,
    all_scope: hit.all_scope,
  }
}

const ambiguous = (text: string, readings: readonly Found[], account: Account): ThreadRefusal =>
  withAddresses(
    {
      kind: "error",
      ...threadToolFailure(
        "ambiguous_target",
        `"${text}" names a thread on a device and a thread named "${text}"; none was picked.`,
        "Pass the exact thread value of the intended thread from candidates.",
      ),
      candidates: readings.map((reading) => ({
        thread: reading.entry.thread_id,
        name: reading.entry.name,
        cwd: reading.entry.cwd,
        preview: reading.entry.preview ?? "",
        updatedAt: reading.entry.updated_at,
        state: reading.entry.status,
        device: reading.entry.transport?.row.device ?? "here",
      })),
    },
    account.here,
    (device) => account.devices.find((row) => row.device === device)?.label,
  )

/**
 * #14048 (`unique_holder`): the refusal when more than one device lists the resolved thread id, this device's book
 * included, one candidate per device; undefined when one device does. Read from the resolution's own account read.
 */
async function otherHolder(
  ctx: ResolveContext,
  hit: Found,
  read: () => Promise<AccountAttempt>,
): Promise<ThreadRefusal | undefined> {
  const attempt = await read()
  if (attempt.kind === "none") return undefined
  if (attempt.kind === "unavailable") return asRefusal(attempt.error)
  if (attempt.kind === "failed")
    return asRefusal(
      threadToolFailure(
        "device_unavailable",
        "The account's session listing could not be read to confirm the session's device.",
        "Retry when the device service is reachable.",
        { reason: attempt.error instanceof Error ? attempt.error.message : String(attempt.error) },
      ),
    )
  const account = attempt.account
  const thread = hit.entry.thread_id
  const holders = [
    ...ctx.local.filter((entry) => entry.thread_id === thread),
    ...account.rows
      .filter((row) => row.device !== account.here && (row.durable_id ?? "") === thread)
      .map((row) => relayAddressEntry(row)),
  ]
  if (new Set(holders.map((entry) => entry.transport?.row.device ?? "here")).size <= 1) return undefined
  return holdersRefusal(
    thread,
    holders,
    account,
    `Session ${thread} is listed on more than one device and nothing names which one sent it; none was picked.`,
  )
}

/**
 * The one resolver (design sections 2-5): `self`, a bare address, or `<device>/<thread>`, over this device's book and
 * the account, read at most once. A device reading is taken only when the first part names a device; when it misses
 * there, or names no device, the whole text is resolved as a bare address (a thread name may contain `/`), and the
 * device's refusal answers only when that also misses. Both readings resolving to different threads is ambiguous.
 */
export async function resolveAddress(
  ctx: ResolveContext,
  text: string,
  opts: ResolveOptions = {},
): Promise<Resolved | ThreadRefusal> {
  const remote = ctx.remote
  let status: Promise<Ready> | undefined
  const ready = (): Promise<Ready> => (status ??= remote === undefined ? Promise.reject() : remoteReady(remote))
  const result = await resolveWith(ctx, text, opts, ready)
  // #15128: devices that did not answer while this device holds their answers name this device as the cause.
  const read = status === undefined ? undefined : await status.catch(() => undefined)
  return localRelayCause(result, read === undefined || "kind" in read ? undefined : read)
}

async function resolveWith(
  ctx: ResolveContext,
  text: string,
  opts: ResolveOptions,
  ready: () => Promise<Ready>,
): Promise<Resolved | ThreadRefusal> {
  const remote = ctx.remote
  if (opts.pin !== undefined)
    return await finish(
      ctx,
      await pinned(remote, opts.pin, remote === undefined ? undefined : ready()),
      undefined,
      opts,
    )
  const parsed = parseAddress(text)
  const read = remote === undefined ? async (): Promise<AccountAttempt> => ({ kind: "none" }) : once(remote, ready)
  const bare = async (address: string, book = ctx) => {
    const resolved = await resolveBare(book, address, opts, read)
    const held =
      opts.unique_holder === true && resolved.result.kind === "ok"
        ? await otherHolder(book, resolved.result, read)
        : undefined
    return await finish(book, held ?? resolved.result, resolved.account, opts)
  }
  if (parsed.kind !== "device") return await bare(text)
  // #12709: the device part is resolved from the roster alone, and the thread part from that one device's reads; the
  // account-wide listing round is read only for the whole text's bare reading.
  const roster = remote === undefined ? undefined : await readRoster(remote, ready()).catch(failed)
  if (remote === undefined || roster?.kind !== "account") {
    if (parsed.device === HERE)
      return await bare(parsed.thread, { ...ctx, local: ctx.localFor?.(parsed.thread) ?? ctx.local })
    const whole = await bare(text)
    if (whole.kind !== "error" || whole.code !== "not_found") return whole
    return (await unreached(remote, ready, parsed.device)) ?? whole
  }
  const device = resolveAccountDevice(roster.account, parsed.device, { online: opts.need === "online" })
  if (device.kind === "error") {
    const whole = await resolveBare(ctx, text, opts, read)
    return whole.result.kind === "ok" ? await finish(ctx, whole.result, whole.account, opts) : device
  }
  const one = device.device.here
    ? roster.account
    : await readAccount(remote, { ready: ready(), roster: roster.account.roster, device: device.device.id })
        .then((read) => (read.kind === "account" ? read.account : read))
        .catch((error: unknown) =>
          asRefusal(
            threadToolFailure(
              "device_unavailable",
              "The account's session listing could not be reached.",
              "Retry when the device service is reachable.",
              { reason: error instanceof Error ? error.message : String(error) },
            ),
          ),
        )
  if ("kind" in one) return one.kind === "none" ? await bare(text) : "error" in one ? asRefusal(one.error) : one
  const ref = { ...device.device, listing: one.listingOf(device.device.id) }
  const onDevice = await resolveOnDevice(ctx, remote, one, ref, parsed.thread, opts, ready())
  if (onDevice.kind === "ok") {
    // The device holds it: the whole text is checked against this device's book alone (a thread here literally named
    // "<device>/<thread>"), never the account-wide round (#12709, design section 2). An id-shaped part needs no check.
    if (idShaped(parsed.thread)) return await finish(ctx, onDevice, one, opts)
    const here = await resolveBare({ ...ctx, remote: undefined }, text, opts, read)
    return here.result.kind === "ok" && here.result.entry.thread_id !== onDevice.entry.thread_id
      ? ambiguous(text, [onDevice, here.result], one)
      : await finish(ctx, onDevice, one, opts)
  }
  // The device does not hold it. An id-shaped part is the device's to answer: no whole-text reading. Any other part may
  // be a name with "/" (a bare name on dev): this device's book, then one account-wide round, before the device's refusal.
  if (idShaped(parsed.thread)) return await finish(ctx, onDevice, one, opts)
  const whole = await resolveBare(ctx, text, opts, read)
  return whole.result.kind === "ok"
    ? await finish(ctx, whole.result, whole.account, opts)
    : await finish(ctx, onDevice, one, opts)
}
