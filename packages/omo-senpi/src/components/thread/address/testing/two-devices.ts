import { writeFileSync } from "node:fs"
import { join } from "node:path"
import type { ThreadAddressEntry } from "../../addressing"
import type {
  AliasHolder,
  HolderMemory,
  RemoteDevice,
  RemoteListing,
  RemoteSessionRow,
  RemoteThreadSurface,
} from "../../remote/ports"
import { createRemoteThreadFixture, ENGINE } from "../../thread-remote-fixture"
import type { ThreadHostSession } from "../../tools"

// Two devices of one account for the address module (#14305): this device (a hex id of its own, so the `here` keyword and
// this device's id are told apart; the base fixture's literal id "here" is renamed on the way out) and device B,
// each with a live thread, an ended thread, a thread whose routing key differs from its durable id, one thread name both
// share and one thread id both hold (a stale copy here, live on B). A third device is offline. Built on
// createRemoteThreadFixture without changing it: every option below is one of its own.

export const HERE = { id: "a11ce0de5e1f0123", name: "this mac" } as const

/** The base fixture names this device "here"; every read of this device's id answers HERE.id instead. */
const BASE_HERE = "here"
const renamed = <T>(value: T): T => {
  if (value === BASE_HERE) return HERE.id as T
  if (Array.isArray(value)) return value.map(renamed) as T
  if (value !== null && typeof value === "object")
    return Object.fromEntries(Object.entries(value).map(([key, field]) => [key, renamed(field)])) as T
  return value
}
const renaming = <T extends object>(target: T, methods: readonly (keyof T)[]): T => {
  const wrapped: Record<PropertyKey, unknown> = Object.fromEntries(Object.entries(target))
  for (const method of methods) {
    const original = target[method]
    if (typeof original === "function")
      wrapped[method as PropertyKey] = async (...args: unknown[]) => renamed(await original.apply(target, args))
  }
  return wrapped as T
}
export const B = { id: "b7c41e09d2a64f1e", name: "Studio Laptop" } as const
/** A second online device carrying B's name, for the ambiguous device name. */
export const B_TWIN = { id: "b7c4ffff00000000", name: "Studio Laptop" } as const
export const OFF = { id: "c0ffee5a1d2b3c4d", name: "attic", last_seen_ms: 1_699_000_000_000 } as const
/** A device whose name is the first part of a thread name that contains "/" ("fix/login"). */
export const FIX = { id: "f1c5d00e77a8b9c0", name: "fix" } as const
/** An online device with no threads that misses the later rounds together with B. */
export const QUIET = { id: "c1a55e0000000001", name: "closet" } as const

export const T = {
  hereLive: "0aa00001-0000-4000-8000-000000000001",
  hereEnded: "0aa00002-0000-4000-8000-000000000002",
  hereShared: "0aa00003-0000-4000-8000-000000000003",
  hereSlash: "0aa00004-0000-4000-8000-000000000004",
  bLive: "0bb00001-0000-4000-8000-000000000001",
  bEnded: "0bb00002-0000-4000-8000-000000000002",
  bShared: "0bb00003-0000-4000-8000-000000000003",
  /** Held on B's disk, listed nowhere: only B's single probe finds it. */
  bProbe: "0bb00004-0000-4000-8000-000000000004",
  /** A thread id no device holds. */
  nowhere: "0ee00001-0000-4000-8000-000000000001",
  /** Live on B; a closed copy of the same id sits on this device (a stale copy). */
  stale: "0dd00001-0000-4000-8000-000000000001",
  fixLogin: "0ff00001-0000-4000-8000-000000000001",
  /** With `prefixTwin`: live on B, sharing its first 8 hex characters with bLive (an ambiguous id prefix). */
  bPrefixTwin: "0bb00001-ffff-4000-8000-00000000000f",
} as const

/** B's listing keys: each differs from its durable id. */
export const KEY = {
  bLive: "rk-b-live",
  bEnded: "rk-b-ended",
  bShared: "rk-b-shared",
  bProbe: "rk-b-probe",
  stale: "rk-stale-on-b",
  fixLogin: "rk-fix-login",
  bPrefixTwin: "rk-b-prefix-twin",
} as const

/** This device's routing ids: each differs from its durable id. */
export const ROUTE = { hereLive: "route-here-live", hereShared: "route-here-shared", hereSlash: "route-here-slash" }

export const NAMES = { hereLive: "alpha", bLive: "beta", bEnded: "beta old", shared: "shared", slash: "fix/login" }
export const ALIAS = { onB: "lane-b", here: "lane-here" } as const

const UPDATED = 1_700_000_000_000

const row = (id: string, key: string, title: string, state = "idle", device: string = B.id): RemoteSessionRow => ({
  device,
  session_id: key,
  durable_id: id,
  title,
  project: "/work/b",
  path: "/work/b",
  state,
  updated_ms: UPDATED,
})

const B_ROWS: readonly RemoteSessionRow[] = [
  row(T.bLive, KEY.bLive, NAMES.bLive),
  row(T.bEnded, KEY.bEnded, NAMES.bEnded, "ended"),
  row(T.bShared, KEY.bShared, NAMES.shared),
  row(T.stale, KEY.stale, "stale live"),
]
const FIX_ROW = row(T.fixLogin, KEY.fixLogin, "login", "idle", FIX.id)

const session = (id: string, route: string, name: string): ThreadHostSession => ({
  sessionId: route,
  durableSessionId: id,
  cwd: process.cwd(),
  name,
  status: "open",
})

/** This device's live sessions, as its endpoint lists them. */
const HERE_SESSIONS: readonly ThreadHostSession[] = [
  session(T.hereLive, ROUTE.hereLive, NAMES.hereLive),
  session(T.hereShared, ROUTE.hereShared, NAMES.shared),
  session(T.hereSlash, ROUTE.hereSlash, NAMES.slash),
]
/** Session files on this device that no engine runs: an ended thread and the stale copy of B's live thread. */
const HERE_DISK: readonly string[] = [T.hereEnded, T.stale]

const live = (id: string, route: string, name: string): ThreadAddressEntry => ({
  thread_id: id,
  name,
  status: "live",
  cwd: process.cwd(),
  created_at: "2026-11-01T00:00:00Z",
  updated_at: null,
  session_ids: [route],
})
const stored = (id: string): ThreadAddressEntry => ({
  thread_id: id,
  name: "",
  status: "resumable",
  cwd: process.cwd(),
  created_at: "2026-11-01T00:00:00Z",
  updated_at: null,
})

/** The same threads as this device's address book holds them, for resolving without the tools. */
const HERE_ENTRIES: readonly ThreadAddressEntry[] = [
  live(T.hereLive, ROUTE.hereLive, NAMES.hereLive),
  live(T.hereShared, ROUTE.hereShared, NAMES.shared),
  live(T.hereSlash, ROUTE.hereSlash, NAMES.slash),
  ...HERE_DISK.map(stored),
]

export type TwoDeviceOptions = {
  /** B misses this listing round: the listing names it incomplete and carries none of its rows. */
  readonly incomplete?: boolean
  /** B answers the first round and misses every later one (#14172). */
  readonly dropsAfterFirstRound?: boolean
  /** B is offline in the roster. */
  readonly bOffline?: boolean
  /** A second online device named like B. */
  readonly twin?: boolean
  /** A third online device that misses every round B misses. */
  readonly quietThird?: boolean
  /** A device named "fix" holding a thread named "login". */
  readonly fix?: boolean
  /** This device's service makes the single probe and may build an ended row (both omo#13037 gates open). */
  readonly probe?: boolean
  /** Devices that do not answer the single probe. */
  readonly silent?: readonly string[]
  /** The device service state (default connected). */
  readonly plan?: string
  /** The cause code the device service names with `plan` (#15128: `streams_not_ready`). */
  readonly statusDetail?: string
  /** A second live thread on B whose id shares bLive's first 8 hex characters. */
  readonly prefixTwin?: boolean
  /** The senders of the deliveries the caller consumed this run (an approved reply goes only to one of them). */
  readonly replySenders?: readonly { readonly session_id: string; readonly name?: string; readonly device?: string }[]
  /** The caller's workspace root (default this process's cwd). */
  readonly callerWorkspaceRoot?: string
  /** Device b's engine is running a turn (a steer to b has a turn to steer). */
  readonly bRunning?: boolean
  /** Write this device's session files to disk, as a device has them (default: listed only, no transcript on disk). */
  readonly sessionFiles?: boolean
  /** B lists the stale copy's id as an ended session instead of a live one. */
  readonly staleEndedOnB?: boolean
  /** The twin device (requires `twin`) also lists the stale copy's id live. */
  readonly staleAlsoOnTwin?: boolean
  /** No device lists the stale copy's id: B's row for it left the listing (#15277). */
  readonly staleGone?: boolean
  /** B left the account's roster, its rows with it. */
  readonly bRemoved?: boolean
  /** The last-listed rows an earlier process saved, shared across fixtures as across processes (#15277). */
  readonly holders?: HolderMemory
}

/**
 * The account of the two devices and this device's tool surface over it. `remote` is the account as every reader sees
 * it; `run` calls a real thread tool on this device; `entries` is this device's address book for resolving directly.
 */
export function createTwoDevices(options: TwoDeviceOptions = {}) {
  const fixture = createRemoteThreadFixture()
  const devices: RemoteDevice[] = [
    ...(options.bRemoved === true ? [] : [{ device: B.id, label: B.name, online: options.bOffline !== true }]),
    { device: OFF.id, label: OFF.name, online: false, last_seen_ms: OFF.last_seen_ms },
    ...(options.twin === true ? [{ device: B_TWIN.id, label: B_TWIN.name, online: true }] : []),
    ...(options.fix === true ? [{ device: FIX.id, label: FIX.name, online: true }] : []),
    ...(options.quietThird === true ? [{ device: QUIET.id, label: QUIET.name, online: true }] : []),
  ]
  const rows = [
    ...B_ROWS.map((entry) =>
      options.staleEndedOnB === true && entry.durable_id === T.stale ? { ...entry, state: "ended" } : entry,
    ),
    ...(options.fix === true ? [FIX_ROW] : []),
    ...(options.prefixTwin === true ? [row(T.bPrefixTwin, KEY.bPrefixTwin, "beta twin")] : []),
    ...(options.staleAlsoOnTwin === true ? [row(T.stale, "rk-stale-on-twin", "stale live", "idle", B_TWIN.id)] : []),
  ].filter(
    (entry) =>
      !(options.staleGone === true && entry.durable_id === T.stale) &&
      !(options.bRemoved === true && entry.device === B.id),
  )
  const aliases = new Map<string, AliasHolder>([
    [ALIAS.onB, { session_id: T.bLive, device: B.id }],
    [ALIAS.here, { session_id: T.hereLive, device: HERE.id }],
  ])
  const account = fixture.account({
    rows,
    devices,
    aliases,
    live: [...rows.map((entry) => entry.session_id), ...rows.flatMap((entry) => entry.durable_id ?? [])],
    ...(options.incomplete === true ? { incomplete: [B.id] } : {}),
    ...(options.plan === undefined ? {} : { plan: options.plan }),
    ...(options.statusDetail === undefined ? {} : { statusDetail: options.statusDetail }),
    ...(options.probe === true ? { wakeFeature: true, ended: { [B.id]: { [T.bProbe]: KEY.bProbe } } } : {}),
    ...(options.silent === undefined ? {} : { silent: options.silent }),
    ...(options.bRunning === true ? { engine: { ...ENGINE, streaming: true, currentTurnId: "7" } } : {}),
  })
  const base: RemoteThreadSurface = {
    ...account.remote,
    client: {
      ...account.remote.client,
      devices: renaming(account.remote.client.devices, ["list"]),
      service: renaming(account.remote.client.service, ["status"]),
    },
    sessions: renaming(account.remote.sessions, ["thisDevice", "devices"]),
    ...(options.holders === undefined ? {} : { lastHolders: options.holders }),
  }
  const withoutB = (listing: RemoteListing): RemoteListing => ({
    rows: listing.rows.filter((entry) => entry.device !== B.id),
    incomplete: [...new Set([...listing.incomplete, B.id, ...(options.quietThird === true ? [QUIET.id] : [])])],
  })
  let round = 0
  // The fixture's client reports no last_seen_ms; the account names when OFF was last seen.
  const client = base.client
  const devicesList = client.devices.list
  const seen: RemoteThreadSurface = {
    ...base,
    client: {
      ...client,
      devices: {
        ...client.devices,
        list: async (...args) => {
          const listed = await devicesList(...args)
          return listed.kind === "ok"
            ? {
                ...listed,
                value: listed.value.map((row) =>
                  row.id === OFF.id ? { ...row, last_seen_ms: OFF.last_seen_ms } : row,
                ),
              }
            : listed
        },
      },
    },
  }
  const listing = seen.sessions.listing
  const remote: RemoteThreadSurface =
    listing === undefined || (options.incomplete !== true && options.dropsAfterFirstRound !== true)
      ? seen
      : {
          ...seen,
          sessions: {
            ...seen.sessions,
            listing: async () => {
              const full = await listing()
              round += 1
              return options.incomplete === true || round > 1 ? withoutB(full) : full
            },
          },
        }
  const tools = fixture.surface(remote, {
    sessions: [...HERE_SESSIONS],
    diskSessions: HERE_DISK,
    caller: T.hereLive,
    ...(options.replySenders === undefined ? {} : { callerReplySenders: () => options.replySenders ?? [] }),
    ...(options.callerWorkspaceRoot === undefined ? {} : { callerWorkspaceRoot: options.callerWorkspaceRoot }),
  })
  // The base fixture lists this device's disk sessions at <agentDir>/<id>.jsonl without writing them; with sessionFiles a
  // session file here is a real file, so a read or an open of it reaches its header as it would on a device.
  if (options.sessionFiles === true)
    for (const id of HERE_DISK)
      writeFileSync(
        join(tools.agentDir, `${id}.jsonl`),
        `${JSON.stringify({ type: "session", id, cwd: process.cwd(), timestamp: "2026-11-01T00:00:00Z" })}\n`,
      )
  return { account, remote, run: tools.run, tools, entries: HERE_ENTRIES, cleanup: fixture.cleanup }
}
