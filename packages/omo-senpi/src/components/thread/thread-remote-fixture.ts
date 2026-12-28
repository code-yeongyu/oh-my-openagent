import { mock } from "bun:test"
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { resolveDeviceRow } from "@oh-my-opencode/thread-address-core"
import {
  deviceRefusal,
  type DeviceRow,
  type RemoteClient,
  type RemoteFailure,
  type ServiceStatus,
  type SessionRow,
  type ThreadHandle,
} from "../remote"

type SignInReasonOf = NonNullable<NonNullable<ServiceStatus["detail"]>["sign_in_reason"]>
import type { ThreadToolName, ThreadToolResult } from "./contracts"
import type { RuntimePhase } from "./gateway/adapter"
import type { SameDeviceWake } from "./gateway/same-device-wake"
import { createInboxDrain } from "./gateway/drain"
import { createGatewayStore, type GatewayStore } from "./gateway/store"
import { FakeSessionRuntime } from "./gateway/testing/fake-runtime"
import type {
  AliasHolder,
  AliasRegistry,
  AliasResult,
  JsonObject,
  RemoteCommandOutcome,
  RemoteDevice,
  RemoteLookupOutcome,
  RemoteSessionRow,
  RemoteThreadSurface,
  RemoteWatchEnd,
  RemoteWatchHandlers,
} from "./remote/ports"
import type { ThreadTranscriptEntry } from "./reader"
import { answerGetEntries, senpiProjector, type FakeEntryLog } from "./thread-remote-entries-fixture"
import { createLookupGate } from "./testing/lookup-gate"
import { createThreadSdk } from "./sdk"
import { createThreadTools, type ThreadHost, type ThreadHostSession } from "./tools"
import type { ThreadCloseOptions, ThreadCloseOutcome } from "./tools/ports"
import type { SessionWatchHandlers } from "./control/wait-settled"
import { createMonitorTargetResolver } from "./tools/monitor-target"

// The listing key (what b's connector assigned) deliberately differs from the durable id (audit class C8, #13017): a test
// that passes with either id proves nothing about which one a tool path matched.
// relayd lists a session's working folder as its `path` (connector catalog.ts: `cwd ?? sessionPath`), never its file
// (#14170); the file is what b's engine names for itself (find_session, an unload's reply).
export const B_FILE = "/home/b/.omo/agent/sessions/dur-on-b.jsonl"
export const B_ROW: RemoteSessionRow = {
  device: "b",
  session_id: "rk-on-b",
  durable_id: "dur-on-b",
  title: "on b",
  project: "/work/b",
  path: "/work/b",
  state: "idle",
  updated_ms: 1_700_000_000_000,
}
/** When b's engine records an unload of its session (the effect's `updatedAt`), on b's clock: after B_ROW's activity. */
export const B_UNLOADED_MS = B_ROW.updated_ms + 60_000
/** When b's engine records a retirement it is asked for (omo#15268). */
export const B_RETIRED_AT = new Date(B_ROW.updated_ms + 120_000).toISOString()

type Sent = {
  readonly via: "endpoint" | "session" | "read" | "watch" | "wake"
  readonly device: string
  readonly session?: string
  readonly rpc?: JsonObject
  /** omo#14271: the engine key an endpoint command named; absent: the device's primary. */
  readonly endpoint?: string
  /** omo#14271: the wait budget the caller passed for this one call (the fallback shares one budget). */
  readonly waitMs?: number
}

type Engine = {
  readonly messages: readonly ThreadTranscriptEntry[]
  readonly interrupt: JsonObject
  readonly streaming: boolean
  readonly pending: number
  readonly currentTurnId?: string
  readonly turnEpoch?: string
  readonly pendingQuestions?: readonly JsonObject[]
  readonly pendingDialogs?: readonly JsonObject[]
}

/** The model catalog b's fake engine serves (and a test can opt this device's host into via `localModels`). */
export const ENGINE_MODELS = [
  { provider: "anthropic", id: "claude-opus", name: "Opus" },
  { provider: "openai", id: "gpt-6" },
] as const

export const ENGINE: Engine = {
  messages: Array.from({ length: 30 }, (_, index) => ({
    role: index % 2 === 0 ? "user" : "assistant",
    content: `message ${index} ${"x".repeat(60)}`,
  })),
  interrupt: { interrupted: false },
  streaming: false,
  pending: 0,
}

/** The levels both legs' engines run in these tests; `xhigh` is refused on both. */
const THINKING_LEVELS: readonly string[] = ["off", "low", "high"]

const unsupported = (member: string): RemoteFailure => ({
  kind: "error",
  code: "unsupported",
  message: `The fake remote client has no ${member}.`,
  next_action: "Fake it in the test that calls it.",
})

/**
 * The remote client of a fake account: its device service state and devices, this device on the self row. `fail` makes
 * every account read settle with that failure (a device service that cannot answer).
 */
export function fakeRemoteClient(account: {
  readonly state: () => string
  /** omo#15863: the reason a sign_in_required service gives (`status.detail.sign_in_reason`), when it gives one. */
  readonly signInReason?: string
  /** #15128: the cause code the service names with its state (`status.detail.code`, e.g. `streams_not_ready`). */
  readonly statusDetail?: string
  readonly here: string | null
  readonly devices: () => readonly RemoteDevice[]
  readonly fail?: RemoteFailure
  /** Only the device list fails with this (the service state still answers). */
  readonly devicesFail?: RemoteFailure
  /** Each account read, by member name, in call order. */
  readonly reads?: string[]
  /** The account listing's rows (sessions.list); absent, sessions.list is unsupported. */
  readonly sessions?: () => readonly RemoteSessionRow[]
}): RemoteClient {
  const row = (device: RemoteDevice): DeviceRow => ({
    id: device.device,
    name: device.label,
    kind: "device",
    platform: "linux",
    online: device.online,
    last_seen_ms: null,
    ...(device.device === account.here ? { self: true as const } : {}),
    caps: { attach: true, machine: false, control: false },
  })
  const none =
    (member: string) =>
    async (..._args: unknown[]): Promise<RemoteFailure> =>
      unsupported(member)
  return {
    service: {
      info: none("service.info"),
      status: async () => {
        account.reads?.push("service.status")
        if (account.fail !== undefined) return account.fail
        const state = account.state() as ServiceStatus["state"]
        const device = account.here === null ? null : { id: account.here, name: account.here }
        return {
          kind: "ok",
          value: {
            state,
            since_ms: 0,
            ...(account.statusDetail === undefined ? {} : { detail: { code: account.statusDetail, action: null } }),
            ...(account.signInReason === undefined
              ? {}
              : {
                  detail: {
                    code: "sign_in_required",
                    action: null,
                    sign_in_reason: account.signInReason as SignInReasonOf,
                  },
                }),
            device,
            origin_configured: true,
            enabled: true,
            service_version: "test",
          },
        }
      },
      setEnabled: none("service.setEnabled"),
      control: none("service.control"),
      setControl: none("service.setControl"),
      bootstrap: none("service.bootstrap"),
      wake: none("service.wake"),
      setWake: none("service.setWake"),
    },
    devices: {
      list: async () => {
        account.reads?.push("devices.list")
        return account.fail ?? account.devicesFail ?? { kind: "ok", value: account.devices().map(row) }
      },
      // The client's own resolver over the same roster, as the real client answers it.
      resolve: async (idOrName) => {
        account.reads?.push("devices.resolve")
        const failed = account.fail ?? account.devicesFail
        if (failed !== undefined) return failed
        const resolved = resolveDeviceRow(account.devices().map(row), idOrName)
        return resolved.kind === "ok" ? { kind: "ok", value: resolved.row } : deviceRefusal(resolved.refusal)
      },
    },
    sessions: {
      list:
        account.sessions === undefined
          ? none("sessions.list")
          : async (filter) => {
              account.reads?.push("sessions.list")
              if (account.fail !== undefined) return account.fail
              const roster = account.devices()
              const rows = (account.sessions?.() ?? []).flatMap((listed): SessionRow[] => {
                const device = roster.find((known) => known.device === listed.device)
                if (device === undefined || (filter?.device !== undefined && filter.device !== listed.device)) return []
                return [
                  {
                    thread: `${listed.device}/${listed.session_id}` as ThreadHandle,
                    ...(listed.durable_id === undefined ? {} : { durable_id: listed.durable_id }),
                    name: listed.title,
                    title: listed.title,
                    device: row(device),
                    project: listed.project,
                    path: listed.path,
                    state: listed.state === "running" || listed.state === "ended" ? listed.state : "idle",
                    archived: false,
                    updated_ms: listed.updated_ms,
                    source: listed.source ?? "live",
                  },
                ]
              })
              return { kind: "ok", value: { revision: 1, rows, unanswered: [] } }
            },
      resolve: none("sessions.resolve"),
      get: none("sessions.get"),
      open: none("sessions.open"),
      send: none("sessions.send"),
      read: none("sessions.read"),
      follow: () => ({
        [Symbol.asyncIterator]: async function* () {
          yield { kind: "failed" as const, failure: unsupported("sessions.follow") }
        },
        stop: () => {},
      }),
      wait: none("sessions.wait"),
      interrupt: none("sessions.interrupt"),
      setModel: none("sessions.setModel"),
      setReasoning: none("sessions.setReasoning"),
      close: none("sessions.close"),
      archive: none("sessions.archive"),
    },
    attach: none("attach"),
    aliases: { resolve: none("aliases.resolve"), set: none("aliases.set"), clear: none("aliases.clear") },
    close: () => {},
  }
}

export const comparable = (result: ThreadToolResult): unknown => {
  const { thread: _thread, link: _link, device: _device, ...rest } = result as Record<string, unknown>
  return rest
}

/**
 * A record the prompt's run writes, as senpi streams it: the prompt's own user message (`message_start`/`message_end`)
 * carries the client message id the prompt named, when it named one and the record names none.
 */
const stampPromptRecord = (record: JsonObject, clientMessageId: unknown): JsonObject => {
  const message = record["message"]
  if (
    typeof clientMessageId !== "string" ||
    (record["type"] !== "message_start" && record["type"] !== "message_end") ||
    typeof message !== "object" ||
    message === null ||
    Array.isArray(message) ||
    (message as JsonObject)["role"] !== "user" ||
    "clientMessageId" in message
  )
    return record
  return { ...record, message: { ...(message as JsonObject), clientMessageId } }
}

export function createRemoteThreadFixture() {
  const directories: string[] = []
  const stores: GatewayStore[] = []
  const cleanup = async () => {
    await Promise.all(stores.splice(0).map((store) => store.dispose()))
    for (const directory of directories.splice(0)) rmSync(directory, { recursive: true, force: true })
  }

  function account(
    options: {
      plan?: string
      /** omo#15863: the sign-in reason this device's service gives with `plan: "sign_in_required"`. */
      signInReason?: string
      /** #15128: the cause code this device's service names with its state (`plan`), e.g. `streams_not_ready`. */
      statusDetail?: string
      online?: boolean
      refuse?: string
      /**
       * #15004: only commands addressed to a session (get_state, admit, ...) are refused with this reason, while b's
       * endpoint commands (find_session) still answer: a starved host whose engine runs but misses its routing deadline.
       */
      refuseSessionCommands?: string
      aliases?: Map<string, AliasHolder>
      noRegistry?: boolean
      engine?: Engine
      promptResponse?: JsonObject
      promptOutcome?: RemoteCommandOutcome
      admitRefuse?: string
      admitOutcome?: RemoteCommandOutcome
      stateOutcomes?: readonly RemoteCommandOutcome[]
      heldDraft?: number
      openData?: JsonObject
      failSessionsList?: boolean
      failAliasesOf?: boolean
      failClaim?: boolean
      /** The alias registry answers the first N resolves, then every later one fails as a network outage would. */
      resolveFailsAfter?: number
      otherHolders?: number
      unwritten?: boolean
      unloadReason?: string
      /** b's engine is running a turn (omo#14234): an unload without interrupt is refused turn_active. */
      busy?: boolean
      /** Deliveries b's engine admitted and has not written; an interrupting unload hands them back. */
      unread?: readonly string[]
      /** b's engine advertises unload_refuse_deliveries (senpi#7006); default true. false = an engine that ignores the field. */
      refusesDeliveries?: boolean
      /** The reason b's engine names when it refuses on unread deliveries (default work_pending). */
      unreadReason?: "work_pending" | "turn_active"
      /** b's engine does not answer get_protocol_info (the read times out). */
      protocolInfoFails?: boolean
      /** b's session is held by an interactive terminal: a current one, or one from before graceful close (senpi 2026.11.5-1). */
      terminal?: "current" | "pre_graceful"
      rowState?: string
      live?: readonly string[]
      records?: readonly JsonObject[]
      /** Entries the session stores once its turn ran (a queued send is stored when the queue drains): served on reads after the turn's records went out. */
      entriesAfterAnswer?: readonly JsonObject[]
      /** The turn finishes before its prompt's reply reaches the sender: its records go out at once, before the aim. */
      recordsBeforeReply?: boolean
      rows?: readonly RemoteSessionRow[]
      /** b's session entries, which its engine pages through `get_entries` (#14047); absent: an engine that pages nothing. */
      entries?: FakeEntryLog
      /** Devices the account listing names as not answering this round. */
      incomplete?: readonly string[]
      /** Each device's round state as the device service names it (`answered`, `timed_out`, `page_cap`, ...). */
      states?: Readonly<Record<string, string>>
      /** Extra devices the account lists beyond this one and b. */
      devices?: readonly RemoteDevice[]
      /** Devices removed from the account: the listing still carries their cached rows, the roster no longer names them. */
      removed?: readonly string[]
      /** The roster as relayd answers it: without this device (its row then comes from thisDeviceName). */
      rosterWithoutSelf?: boolean
      registryDown?: "refused" | "throws" | "signed_out"
      /** Only the claim fails (resolve and aliasesOf still answer): a token that expired between the two calls. */
      claimDown?: "refused" | "signed_out"
      /** The registry has no transfer route (an account service before contract 1.47.0). */
      noTransfer?: boolean
      /** Before the transfer lands, this session takes the alias (a holder that changed after it was read). */
      takenBeforeTransfer?: AliasHolder
      chainCountLimit?: number
      relayKeys?: ReadonlyMap<string, string>
      /** Every session.locate of a created session is refused with this reason (this device signed out mid-create). */
      locateRefuse?: string
      /** omo#13037: sessions a device holds on disk but runs nowhere, by device then durable id, with that device's key. */
      ended?: Readonly<Record<string, Readonly<Record<string, string>>>>
      /** omo#13037: devices whose single-probe lookup gets no answer within the bound. */
      silent?: readonly string[]
      /** Devices whose lookup exceeds the caller's cap. */
      lookupTimeouts?: readonly string[]
      /** Devices whose lookup exceeds the caller's cap while another lookup is in flight, and answers when asked alone. */
      crowdedLookups?: readonly string[]
      /** omo#13037: this device's service carries the wake mark and the single probe (both gates open). Off by default, as shipped. */
      wakeFeature?: boolean
      /** omo#14270: what kind of device b registers as (`cli` daemon or `desktop` app); unset, b names none. */
      bKind?: string
      /** omo#13037: this device's service makes no single probe (the lookup is never made). */
      noLookup?: boolean
      /** omo#13037 review: a sessions port as before the lookup existed (no lookup, no capability read). */
      withoutLookup?: boolean
      /** omo#13037 review: the account's device list cannot be read. */
      devicesFail?: boolean
      /** This device's own id read (device.info): it fails, or the service answers without an id. */
      selfDevice?: "throws" | "unknown"
      /** omo#13037: this device's service cannot carry the wake target (no wake is sent; today's path). */
      noWake?: boolean
      /** #14240: b's host refuses a session command to a key it does not run with this reason (a parked session: `route_unlisted`). Default `unknown_session`. */
      unlistedReason?: string
      /** omo#13037: the wake path's answer; default the consumer's queued envelope with `waiting_on: {kind: "wake"}`. */
      wakeOutcome?: RemoteCommandOutcome
      /** The `get_state` fields a live session reports beyond the engine defaults (`paused`, `holds`). */
      liveState?: JsonObject
      /** b's engine refuses every open_session with this error text (senpi names an unresolvable model `model_unavailable: ...`). */
      openRefuse?: string
      /**
       * #14170: b's session files by durable id, as its engine's `find_session` (senpi#6429) answers them; two files for one id
       * answer ambiguous. Default: b's own session (`B_FILE`). `"none"`: b's engine predates find_session.
       */
      sessionFiles?: Readonly<Record<string, string | readonly [string, string]>> | "none"
      /** The free text b's engine without find_session refuses it with. Default: `Unknown command: find_session`. */
      findSessionRefuse?: string
      /**
       * omo#14271: b's primary engine predates find_session (b's service refuses it `method_unclassified`) while b lists
       * these engine keys; find_session sent to one of the `serving` keys is answered as usual. An engine in `timingOut`
       * does not answer the lookup (a timeout), and `listThrows` makes listing the engines fail.
       */
      engines?: {
        readonly keys: readonly string[]
        readonly serving: readonly string[]
        /** The key the device names as its own (0.1.11+); the fallback skips it by key, never by position. */
        readonly primary?: string
        readonly timingOut?: readonly string[]
        /** Engines of another agent dir: they truthfully answer `none` for a thread they do not hold. */
        readonly none?: readonly string[]
        readonly listThrows?: boolean
      }
      /** b knows a session it just opened only by its relay key (relayKeys), not by its durable id: a listing that has not caught up yet. */
      relayKeyOnly?: boolean
      /** omo#15268: how b's engine answers retire_session: it retires (default), lacks the verb, or does not answer. */
      retireSession?: "retires" | "unsupported" | "uncertain"
      /** omo#15268: durable ids b's engine has already retired; its find_session reports their retirement. */
      retiredOnB?: readonly string[]
      /**
       * #14394: b's engine takes an open_session, but b's route never lists the session it made (a Desktop host whose
       * sessions the service does not route): every session command to it is refused (`unlistedReason`), and the
       * endpoint route (the open's own path) carries no record that names it (relay decision H1, #15393).
       */
      openUnrouted?: boolean
      /**
       * #14397 review L3: b's route lists a session it just opened only after this many session commands to it: until
       * then each is refused `unlistedReason` (`route_unlisted`), though the session is live and reachable after.
       */
      routeLag?: number
      /**
       * The first N creates b's engine takes make the session (under the open's durableSessionId, as an engine with that
       * capability does) and their reply is lost: the device service answers uncertain reply_lost. b lists the session
       * it made, unnamed, from then on.
       */
      openLosesReply?: number
      /** With openLosesReply: b's route never lists the session the lost open made (as openUnrouted). */
      lostUnrouted?: boolean
      /** With openLosesReply: b's engine makes the session under its own id, not the one the open asked for. */
      ignoresDurableSessionId?: boolean
      /** With openLosesReply: the next listing of b after a lost reply fails too, so the create cannot recover on the spot. */
      listFailsAfterLostReply?: boolean
      /**
       * #15002: the first `count` creates are lost on the way (the channel to b closed while they were in flight): the
       * device service answers uncertain request_gone and b made nothing. `landsLate`: b's engine takes each such open
       * after all, just before the next open under the same id reaches it, which senpi refuses `session_id_in_use`.
       */
      openRequestGone?: { readonly count: number; readonly landsLate?: boolean }
      /**
       * #13031: b's engine forks on `open_session { forkFrom }` (senpi#7085, capability `open_session_fork`): a session
       * file it holds (`sessionFiles`) becomes `dur-fork-on-b`; any other source is refused `fork_source_not_local`.
       */
      forks?: boolean
      /** The device service throws on b's admit_external_message (a lost connection mid-delivery). */
      admitThrows?: string
      /** Every get_state after b admitted a delivery is refused with this reason (the read after the admission fails). */
      stateRefusedAfterAdmit?: string
      /** b's engine holds every model switch until its next compaction (senpi `pendingModelSwitch`, #14939). */
      parksModelSwitch?: boolean
      /** The replies to b's first N set_model records are lost after b's engine took them (uncertain reply_lost). */
      setModelLosesReply?: number
    } = {},
  ) {
    const engine = options.engine ?? ENGINE
    // Every session b's listing names has its file on b (B_FILE for b's own), unless a test says otherwise.
    const sessionFiles =
      options.sessionFiles ??
      Object.fromEntries([
        ["dur-on-b", B_FILE],
        ...(options.rows ?? [])
          .filter((row) => row.durable_id !== undefined && row.durable_id !== "dur-on-b")
          .map((row) => [row.durable_id as string, `/home/b/.omo/agent/sessions/${row.durable_id}.jsonl`]),
        // A session a device holds on disk but runs nowhere (omo#13037) has its file there too.
        ...Object.values(options.ended ?? {}).flatMap((held) =>
          Object.keys(held).map((id) => [id, `/home/b/.omo/agent/sessions/${id}.jsonl`]),
        ),
      ])
    const sent: Sent[] = []
    // b's engine ledger of admitted delivery ids (senpi external-admission: a repeated id is already_admitted), and how many
    // admissions its user's open draft still holds (held_draft, taken by nothing).
    const admitted = new Set<string>()
    let heldDraft = options.heldDraft ?? 0
    // How b's next get_state calls end before its engine answers them (a lost reply, a restarted hand), one per call.
    const stateOutcomes = [...(options.stateOutcomes ?? [])]
    // The model, level and held switch b's engine reports in every get_state, as senpi's rpc-session-state does.
    const modelState: { model: JsonObject; thinkingLevel: string; pending: JsonObject | null } = {
      model: { provider: "openai", id: "gpt-6" },
      thinkingLevel: "off",
      pending: null,
    }
    // b's engine's effect ledger for set_model (senpi `runSetModel`): a repeated effect id switches nothing again.
    const modelEffects = new Set<string>()
    let modelSwitches = 0
    let lostSetModelReplies = options.setModelLosesReply ?? 0
    // The session's records a prompt makes it write, held until the follower first reads after the answer: the
    // engine's turn records follow its reply out over the wire, and the CLI's read is the first observable hop after
    // its own bookkeeping for that reply.
    const watchers = new Set<RemoteWatchHandlers>()
    const ends = new Set<(end: RemoteWatchEnd) => void>()
    // Settles when the first watch opens, so a test triggers a status change only once something is watching.
    let watchStarted: () => void = () => {}
    const watching = new Promise<void>((resolve) => {
      watchStarted = resolve
    })
    let answeredPrompt = false
    let recordsOut = false
    // The client message id the answered prompt named: senpi stamps the prompt's own user message with it.
    let promptClientMessageId: unknown
    const writeRecords = () => {
      if (recordsOut) return
      recordsOut = true
      for (const record of options.records ?? [])
        for (const handlers of [...watchers]) handlers.record(stampPromptRecord(record, promptClientMessageId))
    }
    const hops: number[] = []
    const lookups: Array<{ readonly device: string; readonly durable_id: string }> = []
    let lookupsInFlight = 0
    // The device side of one single-probe locate: a crowded one answers silent at the caller's cap and its locate
    // finishes on a later turn of the event loop, as a capped service request does (raced, never cancelled).
    const lookupGate = createLookupGate((device, durableId) => {
      lookups.push({ device, durable_id: durableId })
      if (options.lookupTimeouts?.includes(device) === true)
        return { answer: Promise.resolve({ kind: "silent", reason: "lookup_timeout" }), settled: Promise.resolve() }
      lookupsInFlight += 1
      let finish: () => void = () => {}
      const settled = new Promise<void>((resolve) => {
        finish = () => {
          lookupsInFlight -= 1
          resolve()
        }
      })
      const answer = (async (): Promise<RemoteLookupOutcome> => {
        // Every lookup of one wave is counted before any of them reads the count, and reads it before any leaves.
        await Promise.resolve()
        const crowded = lookupsInFlight > 1
        await Promise.resolve()
        if (crowded && options.crowdedLookups?.includes(device) === true) {
          setImmediate(finish)
          return { kind: "silent", reason: "lookup_timeout" }
        }
        finish()
        if (options.silent?.includes(device) === true) return { kind: "silent", reason: "host_not_answering" }
        const key = options.ended?.[device]?.[durableId]
        return key === undefined ? { kind: "none" } : { kind: "found", key }
      })()
      return { answer, settled }
    }, 3_500)
    const lookupMade = options.noLookup !== true && options.wakeFeature === true
    const deviceReads = { thisDevice: 0, devices: 0 }
    // Account listing reads: `all` asks every device (one round across the account), `device` asks one device.
    const listings = { all: 0, device: 0 }
    const aliases = options.aliases ?? new Map<string, AliasHolder>()
    // The sessions b's engine holds. Its close rules are senpi's (2026.11.5-1): close_session from a connection that never
    // attached is refused unknown_session (senpi#1782); an attached close releases only that hold, so the session ends
    // only with no other holder; unload_session with force drains every hold, and refuses a session with no file yet.
    // b's engine knows its sessions by the listing key; rows a test builds with the durable id as key (titled(), the remote verbs' typed id) are live too.
    const live = new Set(
      options.live ?? [B_ROW.session_id, ...(B_ROW.durable_id === undefined ? [] : [B_ROW.durable_id])],
    )
    // b's engine's retirement store (senpi retire_session): durable id -> retiredAt.
    const retiredOnB = new Map((options.retiredOnB ?? []).map((id) => [id, B_RETIRED_AT] as const))
    // b's engine's run and its unwritten deliveries (omo#14234); an interrupting unload ends the one and hands back the other.
    // The sessions b's engine made for opens whose reply was lost (openLosesReply), as b lists them.
    const made: RemoteSessionRow[] = []
    // Every id a lost open made a session under: its file stays on b after the session ends (senpi unloads only a
    // session with a file).
    const madeIds = new Set<string>()
    // #15002: ids of opens lost on the way that b's engine takes later (openRequestGone.landsLate).
    const landingLate = new Set<string>()
    // #15002: ids whose create was lost on the way; a later create under one is made under it, as senpi's is.
    const goneIds = new Set<string>()
    let goneOpens = options.openRequestGone?.count ?? 0
    const makeSession = (id: string) => {
      made.push({ ...B_ROW, session_id: `rk-${id}`, durable_id: id, title: "" })
      madeIds.add(id)
    }
    let lostReplies = options.openLosesReply ?? 0
    let failNextList = false
    const listed = (): readonly RemoteSessionRow[] => {
      if (failNextList) {
        failNextList = false
        throw new Error("account list failed")
      }
      return [...(options.rows ?? [{ ...B_ROW, state: options.rowState ?? B_ROW.state }]), ...made]
    }
    // The session commands b's route still refuses for the session it opened last (routeLag).
    let lagging = 0
    let lagged: string | undefined
    let busy = options.busy === true
    const unread = [...(options.unread ?? [])]
    const capable = options.refusesDeliveries !== false
    const answer = (rpc: JsonObject, attachedTo?: string): RemoteCommandOutcome => {
      // The engine's real reply envelope, as the device service hands it back (device-service-core's CommandResult.response):
      // every field the tools read lives under `data`.
      const ok = (data: JsonObject): RemoteCommandOutcome => ({
        kind: "ok",
        response: { type: "response", id: null, command: rpc["type"] ?? null, success: true, data },
      })
      if (options.refuse !== undefined) return { kind: "refused", reason: options.refuse }
      if (rpc["type"] === "retire_session") {
        if (options.retireSession === "unsupported") return { kind: "refused", reason: "method_unclassified" }
        if (options.retireSession === "uncertain") return { kind: "uncertain", reason: "reply_lost" }
        const durable = String(rpc["durableSessionId"])
        if (live.has(durable)) return { kind: "refused", reason: "session_live" }
        const alreadyRetired = retiredOnB.has(durable)
        if (!alreadyRetired) retiredOnB.set(durable, B_RETIRED_AT)
        return ok({
          retirement: { retiredAt: retiredOnB.get(durable) ?? B_RETIRED_AT, reason: "requested" },
          alreadyRetired,
        })
      }
      if (attachedTo !== undefined && options.refuseSessionCommands !== undefined)
        return { kind: "refused", reason: options.refuseSessionCommands }
      if (attachedTo !== undefined && attachedTo === lagged && lagging > 0) {
        lagging -= 1
        return { kind: "refused", reason: options.unlistedReason ?? "route_unlisted" }
      }
      if (attachedTo !== undefined && !live.has(attachedTo))
        return { kind: "refused", reason: options.unlistedReason ?? "unknown_session" }
      // A terminal's control endpoint (senpi session-control-commands.ts) names itself in get_protocol_info and takes no
      // close_session; it answers a failed envelope, which the device service reports as this refusal. A current one
      // closes its session only with graceful: true (session-control-close.ts); one from before graceful close takes no
      // unload_session either.
      if (options.terminal !== undefined) {
        const current = options.terminal === "current"
        if (rpc["type"] === "get_protocol_info")
          return ok({
            endpoint_kind: "tui",
            engineVersion: current ? "2026.11.29-2" : "2026.11.5-1",
            capabilities: ["tui_control", ...(current ? ["unload_graceful"] : [])],
          })
        if (rpc["type"] === "close_session" || (rpc["type"] === "unload_session" && !current))
          return { kind: "refused", reason: "unsupported" }
        if (rpc["type"] === "unload_session" && rpc["graceful"] !== true)
          return ok({
            outcome: "refused",
            reason: "unsupported",
            detail: "a terminal's own session closes only with graceful: true, and its terminal then exits",
          })
      }
      if (rpc["type"] === "close_session") {
        if (attachedTo === undefined) return { kind: "refused", reason: "unknown_session" }
        if ((options.otherHolders ?? 0) === 0) live.delete(attachedTo)
        return ok({})
      }
      if (rpc["type"] === "get_protocol_info") {
        if (options.protocolInfoFails === true) return { kind: "refused", reason: "request_timeout" }
        return ok({
          capabilities: [
            ...(capable ? ["unload_session", "unload_refuse_deliveries"] : ["unload_session"]),
            ...(options.forks === true ? ["open_session_fork"] : []),
            // senpi's host capability for creating a session under the asked durableSessionId.
            ...(options.ignoresDurableSessionId === true ? [] : ["durable_session_id"]),
          ],
        })
      }
      if (rpc["type"] === "unload_session" && attachedTo !== undefined) {
        if (options.unloadReason !== undefined)
          return ok({ outcome: "refused", reason: options.unloadReason, detail: `refused: ${options.unloadReason}` })
        if (options.unwritten === true)
          return ok({ outcome: "refused", reason: "unsupported", detail: "the session has no file to reopen it by" })
        if ((options.otherHolders ?? 0) > 0 && rpc["force"] !== true)
          return ok({ outcome: "refused", reason: "attached", detail: "1 other client(s) attached" })
        // senpi session-unload.ts as of #7006 (an engine without the capability ignores `deliveries`).
        const pending = capable ? { pending: { deliveries: [...unread] } } : {}
        if (busy && unread.length > 0 && capable && rpc["deliveries"] === "refuse")
          return ok({
            outcome: "refused",
            reason: options.unreadReason ?? "work_pending",
            detail: "an admitted delivery not yet written",
            ...pending,
          })
        if (busy && rpc["interrupt"] !== true)
          return ok({ outcome: "refused", reason: "turn_active", detail: "an agent run" })
        if (!busy && unread.length > 0 && rpc["interrupt"] !== true)
          return ok({
            outcome: "refused",
            reason: "work_pending",
            detail: "an admitted delivery not yet written",
            ...pending,
          })
        const dropped = rpc["interrupt"] === true ? unread.splice(0) : []
        busy = false
        live.delete(attachedTo)
        // The session ended on b: its engine holds it by neither key, so a later retire_session takes it as file-only.
        for (const row of [B_ROW, ...(options.rows ?? []), ...made])
          if (row.session_id === attachedTo && row.durable_id !== undefined) live.delete(row.durable_id)
        // senpi effect-commands.ts `effectAnswer`: an unload with an `effectId` answers its effect, stamped on b's clock.
        const effectId = rpc["effectId"]
        return ok({
          outcome: "unloaded",
          sessionPath: B_FILE,
          ...(dropped.length > 0 ? { dropped: { deliveries: dropped } } : {}),
          ...(typeof effectId === "string"
            ? {
                effectId,
                state: "done",
                effect: { effectId, kind: "unload", state: "done", updatedAt: new Date(B_UNLOADED_MS).toISOString() },
              }
            : {}),
        })
      }
      if (rpc["type"] === "open_session" && options.openRefuse !== undefined)
        return { kind: "refused", reason: options.openRefuse }
      // senpi reads a sessionPath that is a folder (or empty: its working folder) as a directory and fails (#14170).
      if (
        rpc["type"] === "open_session" &&
        typeof rpc["sessionPath"] === "string" &&
        !rpc["sessionPath"].endsWith(".jsonl")
      )
        return { kind: "refused", reason: "open_failed: EISDIR: illegal operation on a directory, read" }
      if (rpc["type"] === "find_session") {
        if (sessionFiles === "none")
          return { kind: "refused", reason: options.findSessionRefuse ?? "Unknown command: find_session" }
        const asked = String(rpc["durableSessionId"])
        const file =
          sessionFiles[asked] ?? (madeIds.has(asked) ? `/home/b/.omo/agent/sessions/${asked}.jsonl` : undefined)
        if (file === undefined) return ok({ unknown: true })
        if (typeof file !== "string") return ok({ ambiguous: true })
        // `open`: an engine of b holds the session now, under the key its listing row names (or under its id).
        const durable = String(rpc["durableSessionId"])
        const keys = [B_ROW, ...(options.rows ?? [])]
          .filter((row) => row.durable_id === durable)
          .map((row) => row.session_id)
        const relayKey = options.relayKeys?.get(durable)
        const open =
          live.has(durable) || keys.some((key) => live.has(key)) || (relayKey !== undefined && live.has(relayKey))
        const retiredAt = retiredOnB.get(durable)
        return ok({
          found: {
            sessionPath: file,
            cwd: B_ROW.project,
            open,
            ...(retiredAt === undefined ? {} : { retirement: { retiredAt, reason: "requested" } }),
          },
        })
      }
      const createsUnder =
        rpc["type"] === "open_session" &&
        rpc["sessionPath"] === undefined &&
        typeof rpc["durableSessionId"] === "string"
          ? rpc["durableSessionId"]
          : undefined
      // #15002: an open lost on the way earlier reaches b's engine now, just before this one.
      if (createsUnder !== undefined && landingLate.delete(createsUnder)) {
        makeSession(createsUnder)
        live.add(`rk-${createsUnder}`)
        live.add(createsUnder)
      }
      // senpi's registry: two live sessions never share a durable id, so a second create under it is refused.
      if (createsUnder !== undefined && options.ignoresDurableSessionId !== true && live.has(`rk-${createsUnder}`))
        return { kind: "refused", reason: "session_id_in_use" }
      if (createsUnder !== undefined && goneOpens > 0) {
        goneOpens -= 1
        goneIds.add(createsUnder)
        if (options.openRequestGone?.landsLate === true) landingLate.add(createsUnder)
        return { kind: "uncertain", reason: "request_gone" }
      }
      // Only a create's open (it asks for its derived id) loses its reply, never a worktree's short-lived setup session.
      if (
        rpc["type"] === "open_session" &&
        rpc["sessionPath"] === undefined &&
        rpc["durableSessionId"] !== undefined &&
        lostReplies > 0
      ) {
        lostReplies -= 1
        const asked = rpc["durableSessionId"]
        const id = options.ignoresDurableSessionId !== true && typeof asked === "string" ? asked : "dur-made-on-b"
        makeSession(id)
        if (options.lostUnrouted !== true) {
          live.add(`rk-${id}`)
          live.add(id)
        }
        failNextList = options.listFailsAfterLostReply === true
        return { kind: "uncertain", reason: "reply_lost" }
      }
      if (rpc["type"] === "open_session" && options.forks === true && typeof rpc["forkFrom"] === "string") {
        if (sessionFiles === "none" || sessionFiles[rpc["forkFrom"]] === undefined)
          return { kind: "refused", reason: `fork_source_not_local: ${rpc["forkFrom"]}` }
        for (const id of ["dur-fork-on-b", options.relayKeys?.get("dur-fork-on-b") ?? "dur-fork-on-b"]) live.add(id)
        return ok({ sessionId: "rpc-10", state: { durableSessionId: "dur-fork-on-b" } })
      }
      if (rpc["type"] === "open_session") {
        // A reopened file resumes under the id it carries, as senpi's does.
        const opened =
          rpc["sessionPath"] === undefined
            ? createsUnder !== undefined && goneIds.has(createsUnder)
              ? createsUnder
              : "dur-new-on-b"
            : ((sessionFiles === "none"
                ? undefined
                : Object.entries(sessionFiles).find(([, file]) => file === rpc["sessionPath"])?.[0]) ?? "dur-on-b")
        const key = options.relayKeys?.get(opened) ?? opened
        if (options.routeLag !== undefined) {
          lagging = options.routeLag
          lagged = key
        }
        if (options.openUnrouted !== true)
          for (const id of options.relayKeyOnly === true ? [key] : [opened, key]) live.add(id)
        return ok(options.openData ?? { sessionId: "rpc-9", state: { durableSessionId: opened } })
      }
      if (rpc["type"] === "get_state" && stateOutcomes.length > 0) return stateOutcomes.shift() as RemoteCommandOutcome
      if (rpc["type"] === "get_state" && options.stateRefusedAfterAdmit !== undefined && admitted.size > 0)
        return { kind: "refused", reason: options.stateRefusedAfterAdmit }
      if (rpc["type"] === "get_state")
        return ok({
          isStreaming: engine.streaming,
          pendingMessageCount: engine.pending,
          ...(engine.currentTurnId === undefined ? {} : { currentTurnId: engine.currentTurnId }),
          ...(engine.pendingQuestions === undefined ? {} : { pendingQuestions: [...engine.pendingQuestions] }),
          ...(engine.pendingDialogs === undefined ? {} : { pendingDialogs: [...engine.pendingDialogs] }),
          model: { ...modelState.model },
          thinkingLevel: modelState.thinkingLevel,
          pendingModelSwitch: modelState.pending === null ? null : { ...modelState.pending },
          ...options.liveState,
        })
      if (rpc["type"] === "get_messages") return ok({ messages: [...engine.messages] })
      if (rpc["type"] === "get_entries") {
        if (options.entries === undefined) return { kind: "refused", reason: "unsupported" }
        const paged = answerGetEntries(options.entries, rpc)
        return "refused" in paged ? { kind: "refused", reason: paged.refused } : ok(paged.data)
      }
      if (rpc["type"] === "interrupt") return ok(engine.interrupt)
      // b's user set `threads.chainCountLimit` (senpi S32): its engine answers `{success: false, errorCode: "chain_count_limit"}`,
      // which the device service hands back as this refusal (device-service.ts).
      if (
        rpc["type"] === "prompt" &&
        options.chainCountLimit !== undefined &&
        Number(rpc["chainCount"]) > options.chainCountLimit
      )
        return { kind: "refused", reason: "chain_count_limit" }
      if (rpc["type"] === "prompt" && options.promptOutcome !== undefined) return options.promptOutcome
      if (rpc["type"] === "prompt")
        return ok(
          options.promptResponse ??
            (engine.streaming ? { disposition: "queued" } : { disposition: "started", turnId: "turn-b" }),
        )
      if (rpc["type"] === "admit_external_message") {
        if (options.admitRefuse !== undefined) return { kind: "refused", reason: options.admitRefuse }
        if (options.admitOutcome !== undefined) return options.admitOutcome
        if (options.chainCountLimit !== undefined && Number(rpc["chainCount"]) > options.chainCountLimit)
          return { kind: "refused", reason: "chain_count_limit" }
        const epoch = engine.turnEpoch ?? engine.currentTurnId ?? "turn-b"
        const id = String(rpc["deliveryId"])
        if (admitted.has(id)) return ok({ kind: "already_admitted", turnId: epoch })
        if (heldDraft > 0) {
          heldDraft -= 1
          return ok({ kind: "held_draft", turnId: epoch })
        }
        if (rpc["deliverAs"] === "steer") {
          if (!engine.streaming || rpc["expectedTurnId"] !== engine.currentTurnId)
            return ok({ kind: "turn_conflict", turnId: epoch })
          admitted.add(id)
          return ok({ kind: "steered", turnId: epoch })
        }
        admitted.add(id)
        // The contract: a started admission names the turn the admitted message starts, the one after the idle epoch.
        // The engine answers the idle epoch today (code-yeongyu/senpi#7478, omo#15013); the fake models the contract,
        // and the cross-device proof harness against the real engine is what shows the defect.
        const started = /^\d+$/.test(epoch) ? String(Number(epoch) + 1) : epoch
        return ok(engine.streaming ? { kind: "queued", turnId: epoch } : { kind: "started", turnId: started })
      }
      if (rpc["type"] === "get_available_models") return ok({ models: [...ENGINE_MODELS] })
      if (rpc["type"] === "set_model") {
        const effectId = typeof rpc["effectId"] === "string" ? rpc["effectId"] : undefined
        if (effectId === undefined || !modelEffects.has(effectId)) {
          if (effectId !== undefined) modelEffects.add(effectId)
          modelSwitches += 1
          const switched = { provider: String(rpc["provider"]), id: String(rpc["modelId"]) }
          if (options.parksModelSwitch === true) modelState.pending = switched
          else modelState.model = switched
        }
        if (lostSetModelReplies > 0) {
          lostSetModelReplies -= 1
          return { kind: "uncertain", reason: "reply_lost" }
        }
        return ok({ provider: rpc["provider"] ?? null, id: rpc["modelId"] ?? null })
      }
      if (rpc["type"] === "get_available_thinking_levels") return ok({ levels: [...THINKING_LEVELS] })
      // The engine refuses a level the active model cannot run with its text as the error (device-service.ts: errorCode, else error).
      if (rpc["type"] === "set_thinking_level")
        return THINKING_LEVELS.includes(String(rpc["level"]))
          ? ok({})
          : { kind: "refused", reason: `Thinking level ${String(rpc["level"])} is not supported by the active model.` }
      return ok({})
    }
    const devices: RemoteDevice[] = [
      ...(options.rosterWithoutSelf === true ? [] : [{ device: "here", label: "this mac", online: true }]),
      {
        device: "b",
        label: "studio",
        online: options.online ?? true,
        ...(options.bKind === undefined ? {} : { kind: options.bKind }),
      },
      ...(options.devices ?? []),
    ]
    for (const device of [
      ...(options.rows ?? []).map((row) => row.device),
      ...Object.keys(options.ended ?? {}),
      ...(options.silent ?? []),
      ...(options.lookupTimeouts ?? []),
      ...(options.crowdedLookups ?? []),
    ])
      if (!devices.some((known) => known.device === device) && !(options.removed ?? []).includes(device))
        devices.push({ device, label: device, online: true })
    const registryCalls: string[] = []
    /** Every session.locate probe the tools sent, by device. */
    const located: { readonly device: string; readonly session: string }[] = []
    const accountReads: string[] = []
    const down = <T>(): Promise<AliasResult<T>> =>
      options.registryDown === "throws"
        ? Promise.reject(new Error("alias registry connection reset"))
        : Promise.resolve({
            kind: "error",
            error: {
              code: "alias_registry_unavailable",
              message: "the alias registry could not be reached",
              details: { reason: options.registryDown === "signed_out" ? "sign_in" : "network" },
            },
          })
    const registry: AliasRegistry = {
      claim: async ({ alias, holder }) => {
        registryCalls.push("claim")
        if (options.registryDown !== undefined) return await down()
        if (options.claimDown !== undefined)
          return {
            kind: "error",
            error: {
              code: "alias_registry_unavailable",
              message: "the alias registry refused the claim",
              details: { reason: options.claimDown === "signed_out" ? "sign_in" : "network" },
            },
          }
        if (options.failClaim === true) throw new Error("alias registry failed")
        const held = aliases.get(alias)
        if (held !== undefined && held.session_id !== holder.session_id)
          return {
            kind: "error",
            error: { code: "alias_taken", message: `alias ${alias} is taken`, details: { holder: held } },
          }
        aliases.set(alias, holder)
        return { kind: "ok", value: { alias, holder } }
      },
      rename: async ({ session_id, from, to }) => {
        const held = aliases.get(to)
        if (held !== undefined && held.session_id !== session_id)
          return {
            kind: "error",
            error: { code: "alias_taken", message: `alias ${to} is taken`, details: { holder: held } },
          }
        const holder = aliases.get(from)
        if (holder === undefined) return { kind: "error", error: { code: "alias_not_found", message: "no such alias" } }
        aliases.delete(from)
        aliases.set(to, holder)
        return { kind: "ok", value: { alias: to, holder } }
      },
      ...(options.noTransfer === true
        ? {}
        : {
            // The service's transfer (contract 1.47.0): one step; an expected holder that is not the holder is alias_taken.
            transfer: async ({
              alias,
              to,
              expected_from,
            }: {
              alias: string
              to: AliasHolder
              expected_from?: string
            }) => {
              registryCalls.push("transfer")
              if (options.takenBeforeTransfer !== undefined) aliases.set(alias, options.takenBeforeTransfer)
              const held = aliases.get(alias)
              if (expected_from !== undefined && held?.session_id !== expected_from)
                return held === undefined
                  ? { kind: "error" as const, error: { code: "alias_not_found" as const, message: "no such alias" } }
                  : {
                      kind: "error" as const,
                      error: {
                        code: "alias_taken" as const,
                        message: `alias ${alias} is taken`,
                        details: { holder: held },
                      },
                    }
              for (const [other, holder] of aliases) if (holder.session_id === to.session_id) aliases.delete(other)
              aliases.set(alias, to)
              return { kind: "ok" as const, value: { alias, holder: to } }
            },
          }),
      release: async ({ alias }) => ({ kind: "ok", value: { released: aliases.delete(alias) } }),
      resolve: async (alias) => {
        registryCalls.push("resolve")
        if (options.registryDown !== undefined) return await down()
        if (
          options.resolveFailsAfter !== undefined &&
          registryCalls.filter((call) => call === "resolve").length > options.resolveFailsAfter
        )
          return {
            kind: "error",
            error: {
              code: "alias_registry_unavailable",
              message: "the alias registry did not answer",
              details: { reason: "network" },
            },
          }
        const held = aliases.get(alias)
        return held === undefined
          ? { kind: "error", error: { code: "alias_not_found", message: "no such alias" } }
          : { kind: "ok", value: held }
      },
      aliasesOf: async (ids) =>
        registryCalls.push("aliasesOf") > 0 && options.failAliasesOf === true
          ? Promise.reject(new Error("alias registry failed"))
          : options.registryDown !== undefined
            ? await down()
            : {
                kind: "ok",
                value: new Map(
                  [...aliases]
                    .filter(([, holder]) => ids.includes(holder.session_id))
                    .map(([alias, holder]) => [holder.session_id, alias]),
                ),
              },
    }
    const remote: RemoteThreadSurface = {
      loadProjector: async () => senpiProjector,
      client: fakeRemoteClient({
        state: () => options.plan ?? "connected",
        ...(options.signInReason === undefined ? {} : { signInReason: options.signInReason }),
        ...(options.statusDetail === undefined ? {} : { statusDetail: options.statusDetail }),
        // This device's own id comes from the same account read: unknown names no device, a failed read fails it.
        here: options.selfDevice === "unknown" ? null : "here",
        devices: () => devices,
        sessions: () => options.rows ?? [],
        reads: accountReads,
        ...(options.selfDevice === "throws"
          ? {
              fail: { kind: "error", code: "device_unavailable", message: "device.info failed", next_action: "Retry." },
            }
          : {}),
        ...(options.devicesFail === true
          ? {
              devicesFail: {
                kind: "error",
                code: "device_unavailable",
                message: "closed",
                next_action: "Retry.",
              } as const,
            }
          : {}),
      }),
      sessions: {
        status: async () => {
          accountReads.push("port.status")
          return { state: options.plan ?? "connected" }
        },
        thisDevice: async () => {
          accountReads.push("port.thisDevice")
          deviceReads.thisDevice += 1
          if (options.selfDevice === "throws") throw new Error("device.info failed")
          return options.selfDevice === "unknown" ? null : "here"
        },
        thisDeviceName: async () => "this mac",
        devices: async () => {
          accountReads.push("port.devices")
          deviceReads.devices += 1
          if (options.devicesFail === true) throw new Error("closed")
          return devices
        },
        sessions: async (filter) => {
          if (filter?.device === undefined) listings.all += 1
          else listings.device += 1
          if (options.failSessionsList === true) throw new Error("account list failed")
          const rows = listed()
          return filter?.device === undefined ? rows : rows.filter((row) => row.device === filter.device)
        },
        listing: async (filter) => {
          if (filter?.device === undefined) listings.all += 1
          else listings.device += 1
          if (options.failSessionsList === true) throw new Error("account list failed")
          const rows = listed()
          const incomplete = options.incomplete ?? []
          const states = options.states === undefined ? {} : { states: options.states }
          return filter?.device === undefined
            ? { rows, incomplete, ...states }
            : {
                rows: rows.filter((row) => row.device === filter.device),
                incomplete: incomplete.filter((device) => device === filter.device),
                ...states,
              }
        },
        endpointCommand: async (device, rpc, endpointOptions) => {
          const endpoint = endpointOptions?.endpoint
          sent.push({
            via: "endpoint",
            device,
            rpc,
            ...(endpoint === undefined ? {} : { endpoint }),
            ...(endpointOptions?.waitMs === undefined ? {} : { waitMs: endpointOptions.waitMs }),
          })
          // Relay decision H1 (#15393, #13880): the engine-facing sessionId comes from the route only, so the relay refuses an
          // endpoint record that names one before any engine sees it.
          if ("sessionId" in rpc) return { kind: "refused", reason: "malformed" }
          const engines = options.engines
          if (engines !== undefined && rpc["type"] === "find_session") {
            if (engines.timingOut?.includes(endpoint ?? "")) return { kind: "uncertain", reason: "reply_lost" }
            if (engines.none?.includes(endpoint ?? ""))
              return {
                kind: "ok",
                response: {
                  type: "response",
                  id: null,
                  command: "find_session",
                  success: true,
                  data: { unknown: true },
                },
              }
            if (!engines.serving.includes(endpoint ?? "")) return { kind: "refused", reason: "method_unclassified" }
          }
          return answer(rpc)
        },
        ...(options.engines === undefined
          ? {}
          : {
              endpointKeys: async () => {
                if (options.engines?.listThrows === true) throw new Error("session.endpoints failed")
                return {
                  keys: options.engines?.keys ?? [],
                  ...(options.engines?.primary === undefined ? {} : { primary: options.engines.primary }),
                }
              },
            }),
        // This fake device lists a created session by the id its create reply names.
        locate: async (device, engineId) => {
          located.push({ device, session: engineId })
          if (options.locateRefuse !== undefined) return { kind: "refused", reason: options.locateRefuse }
          // A device's relay connector keys each session it lists by a relay key, kept beside the durable id (relayKeys).
          // Without relay keys, the key the engine holds the session under now: a listed key it runs, else the id itself.
          if (options.relayKeys === undefined) {
            const listedKeys = [B_ROW, ...(options.rows ?? []), ...made]
              .filter((row) => row.durable_id === engineId)
              .map((row) => row.session_id)
            return { kind: "ok", sessionId: listedKeys.find((key) => live.has(key)) ?? engineId }
          }
          const key = options.relayKeys.get(engineId)
          return key === undefined ? { kind: "refused", reason: "session_not_found" } : { kind: "ok", sessionId: key }
        },
        sessionCommand: async (device, session, rpc) => {
          sent.push({ via: "session", device, session, rpc })
          if (rpc["type"] === "admit_external_message" && options.admitThrows !== undefined)
            throw new Error(options.admitThrows)
          const outcome = answer(rpc, session)
          if (rpc["type"] === "prompt" && outcome.kind === "ok") {
            answeredPrompt = true
            promptClientMessageId = rpc["clientMessageId"]
            if (options.recordsBeforeReply === true) writeRecords()
          }
          return outcome
        },
        watch: async (device, session, handlers, watchOptions) => {
          sent.push({ via: "watch", device, session })
          if (options.refuse !== undefined) return { kind: "refused", reason: options.refuse }
          watchers.add(handlers)
          let end: (reason: RemoteWatchEnd) => void = () => {}
          const ended = new Promise<RemoteWatchEnd>((resolve) => {
            end = resolve
          })
          ends.add(end)
          watchStarted()
          const initial =
            watchOptions?.baseline === true
              ? { initial: { status: engine.streaming ? "running" : "idle", sessionId: session } }
              : {}
          return {
            kind: "ok",
            watch: {
              ended,
              stop: () => {
                watchers.delete(handlers)
                end("stopped")
              },
              ...initial,
            },
          }
        },
        canLookup: async () => options.wakeFeature === true && options.noLookup !== true,
        lookup: async (device, durableId) =>
          lookupMade ? await lookupGate.lookup(device, durableId) : { kind: "unavailable" },
        lookupAlone: async (device, durableId, waitMs) =>
          lookupMade ? await lookupGate.lookupAlone(device, durableId, waitMs) : { kind: "unavailable" },
        canWake: async () => options.wakeFeature === true && options.noWake !== true,
        wake: async (device, durableId, rpc) => {
          if (options.noWake === true || options.wakeFeature !== true) return { kind: "unavailable" }
          sent.push({ via: "wake", device, session: durableId, rpc })
          return (
            options.wakeOutcome ?? {
              kind: "ok",
              response: {
                type: "response",
                success: true,
                data: {
                  kind: "queued",
                  stored_command_id: "stored-1",
                  deduplicated: false,
                  waiting_on: { kind: "wake" },
                },
              },
            }
          )
        },
        read: async (device, session) => {
          sent.push({ via: "read", device, session })
          const drained = recordsOut
          if (answeredPrompt) writeRecords()
          return {
            kind: "ok",
            response: {
              entries: [
                { role: "user", content: "hi b" },
                { role: "assistant", content: "hello from b" },
                ...(drained ? (options.entriesAfterAnswer ?? []) : []),
              ],
            },
          }
        },
      },
      ...(options.noRegistry === true ? {} : { aliases: registry }),
      // The field senpi's prompt record carries the count in (S32, rpc.md `chainCount`).
      chain: {
        stamp: (record, hop) => {
          hops.push(hop)
          return { ...record, chainCount: hop }
        },
      },
    }
    if (options.withoutLookup === true) {
      const { lookup: _lookup, lookupAlone: _lookupAlone, canLookup: _canLookup, ...plain } = remote.sessions
      ;(remote as { sessions: typeof plain }).sessions = plain
    }
    const endWatches = (reason: RemoteWatchEnd) => {
      for (const end of [...ends]) end(reason)
    }
    /** The device comes online or goes offline in the account's roster, as its service would report it. */
    const setOnline = (device: string, online: boolean): void => {
      const at = devices.findIndex((known) => known.device === device)
      const known = devices[at]
      if (known === undefined) throw new Error(`${device} is not in the roster`)
      devices[at] = { ...known, online }
    }
    return {
      remote,
      setOnline,
      sent,
      /** How many model switches b's engine took (a replayed effect id is not one). */
      modelSwitches: () => modelSwitches,
      hops,
      aliases,
      live,
      registryCalls,
      lookups,
      listings,
      deviceReads,
      watchers,
      watching,
      endWatches,
      accountReads,
      located,
    }
  }

  function surface(
    remote: RemoteThreadSurface | undefined,
    extra: {
      callerCause?: () => string | undefined
      callerChainHop?: () => number
      callerWorkspaceRoot?: string
      callerName?: () => string | undefined
      callerReplyTargets?: () => readonly string[]
      callerReplySenders?: () => readonly {
        readonly session_id: string
        readonly name?: string
        readonly device?: string
      }[]
      env?: Readonly<Record<string, string | undefined>>
      sessions?: ThreadHostSession[]
      engine?: Engine
      caller?: string
      diskSessions?: readonly string[]
      /** #14274: the name a disk session's thread had (by durable id); absent ids have none. */
      diskNames?: Readonly<Record<string, string>>
      closeOutcome?: ThreadCloseOutcome
      /** The deliveries this device's host hands back unread when it closes (omo#14234). */
      closeDropped?: readonly string[]
      /** How this device's engine takes `set_session_archived`: `absent` = a host port without it, `refused` = an older engine. */
      archive?: "absent" | "refused"
      /** Look session files up where senpi writes them, `<agentDir>/sessions`, as the component does. */
      sessionsDirectory?: boolean
      /** This device's engine refuses every open_session with this error text, as its host client throws it. */
      openThrows?: string
      /** omo#15268: how this device's engine takes retire_session; \`absent\` = a host port without the method. Default: it retires. */
      engineRetire?: "retires" | "unenforced" | "throws" | "absent"
      /**
       * #14060: the first N opens CREATE the session (under the asked `durableSessionId`, as a host with that capability
       * does) and then lose the reply: the connection closes before the response arrives.
       */
      openLosesReply?: number
      /** With `openLosesReply`: the next listing after a lost reply fails too, so the create cannot recover on the spot. */
      listFailsAfterLostReply?: boolean
      /** With `openLosesReply`: the host has no `durable_session_id` capability and creates under an id of its own. */
      ignoresDurableSessionId?: boolean
      /** How long a create waits for its first prompt to start on this device; 0 by default (the drain below is synchronous). */
      firstPromptWaitMs?: number
      /**
       * A session this device's host creates drains its inbox as a live new session does (its control endpoint
       * registered); with this set it never does, so a delivery to it stays queued (the held-thread report).
       */
      createdNeverDrains?: boolean
      /** With `createdNeverDrains`: the host still registers the session with the gateway (an endpoint that never drains). */
      createdRegisters?: boolean
      /** The live session here (`dur-local`) drains each delivery at once, in this phase (a busy turn, a question). */
      localDrainsIn?: RuntimePhase
      /**
       * #13031: this device's engine forks on `open_session { forkFrom }` (senpi#7085): a live session here becomes
       * `dur-fork-here`; any other source is refused `fork_source_not_local`, as the host client throws it.
       */
      forks?: boolean
      /**
       * #14623 review round 2: the store commits this receipt admission (1-based, every key counted, lookups not) and then its worker
       * exits before the reply reaches the tool, which sees the call fail as the store's.
       */
      loseAdmissionReply?: number
      /** #13426: called as this device's endpoints are listed, before `listingGate` is awaited. */
      onListing?: () => void
      /** #13426: this device's listing answers only once this settles (a call still building its view). */
      listingGate?: Promise<void>
      /** A session this device's host closes leaves its listing, as a real host's unloaded session does. */
      closeUnlists?: boolean
      /** This process's same-device wake (its carrier), which answers a send to a session no endpoint drains. */
      sameDeviceWake?: SameDeviceWake
      /** Where an unexpected exception goes (B8), for the tools and the SDK alike. */
      onUnexpected?: (error: unknown) => unknown
      /** #15901: the engine version a session this device's host opens reports (the host the installed build ensured). */
      openedEngineVersion?: string
      /** #15901: the engine version installed on this device; absent, none is known and no engine_outdated is claimed. */
      installedEngineVersion?: () => Promise<string | undefined>
      /**
       * #15901: what this device's engine adds to its `get_state` reply (`isCompacting`, `pendingMessageCount`,
       * `lifecycle`, ...): `before` until the session is interrupted, `afterInterrupt` (default nothing) from then on.
       */
      localState?: { readonly before: JsonObject; readonly afterInterrupt?: JsonObject }
      /** Model catalog this device's fake host advertises; empty by default so shipped-surface captures stay unchanged. */
      localModels?: readonly { readonly provider: string; readonly id: string; readonly name?: string }[]
    } = {},
  ) {
    const engine = extra.engine ?? ENGINE
    const local: ThreadHostSession = {
      sessionId: "route-local",
      durableSessionId: "dur-local",
      cwd: process.cwd(),
      name: "local peer",
      status: "open",
    }
    const sessions = extra.sessions ?? [local]
    let lostReplies = extra.openLosesReply ?? 0
    let listFails = false
    const createdIds = new Set<string>()
    const openSession = mock(async (request: Parameters<ThreadHost["openSession"]>[0]) => {
      if (extra.openThrows !== undefined) throw new Error(extra.openThrows)
      if (extra.forks === true && request.forkFrom !== undefined) {
        if (!sessions.some((session) => session.durableSessionId === request.forkFrom))
          throw new Error(`fork_source_not_local: ${request.forkFrom}`)
        const fork: ThreadHostSession = {
          sessionId: "route-fork",
          durableSessionId: "dur-fork-here",
          cwd: process.cwd(),
          name: null,
          status: "open",
        }
        sessions.push(fork)
        return fork
      }
      // An engine opening a session file on disk resumes it under the id in that file's header, as senpi does.
      const resumed =
        "sessionPath" in request && typeof request.sessionPath === "string" && existsSync(request.sessionPath)
          ? (JSON.parse(readFileSync(request.sessionPath, "utf8").split("\n")[0] ?? "{}") as { id?: string }).id
          : undefined
      const losing = extra.openLosesReply !== undefined
      const created: ThreadHostSession = {
        sessionId: losing ? `route-created-${sessions.length}` : "route-created",
        durableSessionId:
          resumed ??
          (losing && extra.ignoresDurableSessionId !== true && request.durableSessionId !== undefined
            ? request.durableSessionId
            : losing
              ? `dur-created-${sessions.length}`
              : "dur-created-here"),
        cwd: process.cwd(),
        name: null,
        status: "open",
        ...(extra.openedEngineVersion === undefined ? {} : { engine_version: extra.openedEngineVersion }),
      }
      sessions.push(created)
      if (created.durableSessionId !== undefined) createdIds.add(created.durableSessionId)
      if (lostReplies > 0) {
        lostReplies -= 1
        listFails = extra.listFailsAfterLostReply === true
        throw new Error("thread RPC connection closed before the response arrived")
      }
      return created
    })
    const closed: Array<readonly [string, string | undefined]> = []
    const forcedCloses: string[] = []
    const closeRequests: ThreadCloseOptions[] = []
    // The interrupt records this device's endpoint received, as b's engine's arrive in `sent`.
    const interrupts: JsonObject[] = []
    const setSessionName = mock(async (_sessionId: string, _name: string) => {})
    const archived: Array<readonly [string, boolean, string | undefined]> = []
    const setSessionArchived = async (sessionId: string, value: boolean, durableId?: string) => {
      if (extra.archive === "refused") throw new Error("unsupported:set_session_archived")
      archived.push([sessionId, value, durableId])
    }
    // How often this device's endpoints were listed (the local enumeration a send can cost).
    let localListings = 0
    // How often a session on this device was prompted directly (a delivery never prompts; this counts any leak).
    let localPrompts = 0
    const localModel: { model: { provider: string; id: string }; thinkingLevel: string } = {
      model: { provider: "openai", id: "gpt-6" },
      thinkingLevel: "off",
    }
    // The session watches open on this device's endpoint, as b's are in `watchers`; `watching` settles at the first.
    const watchers = new Set<SessionWatchHandlers>()
    const ends = new Set<(reason: string) => void>()
    let watchStarted: () => void = () => {}
    const watching = new Promise<void>((resolve) => {
      watchStarted = resolve
    })
    // The durable ids this device's engine was asked to retire (omo#15268).
    const engineRetired: string[] = []
    const host: ThreadHost = {
      socket: "/tmp/thread-remote-test.sock",
      ...(extra.forks === true ? { capabilities: async () => ["open_session_fork"] } : {}),
      listSessions: async () => {
        localListings += 1
        extra.onListing?.()
        if (extra.listingGate !== undefined) await extra.listingGate
        if (listFails) {
          listFails = false
          throw new Error("thread RPC connection closed before the response arrived")
        }
        return sessions
      },
      openSession,
      ...(extra.engineRetire === "absent"
        ? {}
        : {
            retireSession: async (durableId: string) => {
              engineRetired.push(durableId)
              if (extra.engineRetire === "throws")
                throw new Error("thread RPC connection closed before the response arrived")
              return extra.engineRetire === "unenforced"
                ? { kind: "unenforced" as const }
                : { kind: "retired" as const, already: false }
            },
          }),
      getMessages: async () => [...engine.messages],
      // The model and level this device's engine reports, as senpi's rpc-session-state does (#14939).
      getState: async () => ({
        isStreaming: false,
        model: { ...localModel.model },
        thinkingLevel: localModel.thinkingLevel,
        ...(interrupts.length === 0 ? extra.localState?.before : extra.localState?.afterInterrupt),
      }),
      prompt: async () => {
        localPrompts += 1
        return { turnId: "turn-local" }
      },
      interrupt: async (_sessionId, request) => {
        interrupts.push({ type: "interrupt", ...request })
        return engine.interrupt
      },
      setSessionName,
      setModel: async (_s, provider, id) => {
        localModel.model = { provider, id }
        return { provider, id }
      },
      getAvailableModels: async () => [...(extra.localModels ?? [])],
      setThinkingLevel: async (_s, level) => {
        if (!THINKING_LEVELS.includes(level))
          throw new Error(`thinking_level_unsupported:Thinking level ${level} is not supported by the active model.`)
        localModel.thinkingLevel = level
      },
      getAvailableThinkingLevels: async () => [...THINKING_LEVELS],
      closeSession: async (sessionId, durableId, options) => {
        closed.push([sessionId, durableId])
        if (options?.force === true) forcedCloses.push(sessionId)
        closeRequests.push(options ?? {})
        if (extra.closeUnlists === true && (extra.closeOutcome ?? "closed") === "closed") {
          const index = sessions.findIndex((session) => session.sessionId === sessionId)
          if (index !== -1) sessions.splice(index, 1)
        }
        return { outcome: extra.closeOutcome ?? "closed", dropped_deliveries: extra.closeDropped ?? [] }
      },
      ...(extra.archive === "absent" ? {} : { setSessionArchived }),
      watchSession: async (_sessionId, handlers) => {
        watchers.add(handlers)
        let end: (reason: string) => void = () => {}
        const ended = new Promise<string>((resolve) => {
          end = resolve
        })
        ends.add(end)
        watchStarted()
        return {
          kind: "ok",
          watch: {
            ended,
            initial: { status: engine.streaming ? "running" : "idle" },
            stop: () => {
              watchers.delete(handlers)
              end("stopped")
            },
          },
        }
      },
    }
    const agentDir = mkdtempSync(join(tmpdir(), "thread-remote-"))
    directories.push(agentDir)
    const store = createGatewayStore({ agentDir })
    stores.push(store)
    // Session files with no live owner: the address book lists them from disk, and no host holds them.
    const disk = (extra.diskSessions ?? []).map((id) => ({
      durable_id: id,
      name: extra.diskNames?.[id] ?? null,
      cwd: process.cwd(),
      created_at: "2026-11-01T00:00:00Z",
      updated_at: null,
      session_path: join(agentDir, `${id}.jsonl`),
      source_host: null,
    }))
    const caller = extra.caller ?? "dur-caller"
    // Every delivery the gateway takes for a session on this device, by target: a local thread_send's real call.
    const enqueued: Array<Parameters<GatewayStore["enqueue"]>[0]> = []
    // A session this device's host created drains a delivery as its registered control endpoint does: one idle runtime
    // per pass, so its first prompt starts.
    const drainCreated = async (durableId: string, phase?: RuntimePhase): Promise<readonly string[]> => {
      const runtime = new FakeSessionRuntime(join(agentDir, `${durableId}.jsonl`), durableId, process.cwd())
      if (phase !== undefined) runtime.phaseValue = phase
      const drain = createInboxDrain({ store, runtime, durableId, sessionPath: () => runtime.sessionPath })
      await drain.drain({ reason: "command" })
      drain.stop()
      return runtime.enqueueCalls.map((call) => call.delivery_id)
    }
    let admissions = 0
    const countedStore = new Proxy(store, {
      get: (target, property, receiver) =>
        property === "toolReceiptBegin" && extra.loseAdmissionReply !== undefined
          ? async (request: Parameters<GatewayStore["toolReceiptBegin"]>[0]) => {
              const admission = await target.toolReceiptBegin(request)
              // A lookup (#13426 `inspect`) reserves nothing, so only admissions count.
              if (request.inspect === true) return admission
              admissions++
              if (admissions === extra.loseAdmissionReply) throw new Error("the gateway store worker exited (1)")
              return admission
            }
          : property === "enqueue"
            ? async (request: Parameters<GatewayStore["enqueue"]>[0]) => {
                enqueued.push(request)
                const outcome = await target.enqueue(request)
                if (createdIds.has(request.target_durable_id) && extra.createdRegisters === true)
                  await target.registerIncarnation({
                    durable_id: request.target_durable_id,
                    incarnation: "runtime-created",
                    endpoint: { socket: join(agentDir, "created-endpoint.sock"), kind: "rpc_host" },
                  })
                if (
                  outcome.kind === "inserted" &&
                  createdIds.has(request.target_durable_id) &&
                  extra.createdNeverDrains !== true
                )
                  await drainCreated(request.target_durable_id)
                if (
                  outcome.kind === "inserted" &&
                  request.target_durable_id === local.durableSessionId &&
                  extra.localDrainsIn !== undefined
                )
                  await drainCreated(request.target_durable_id, extra.localDrainsIn)
                return outcome
              }
            : Reflect.get(target, property, receiver),
    })
    const toolOptions: Parameters<typeof createThreadTools>[0] = {
      host,
      loadResume: async () => (await import("./control/resume")).resumeAddress,
      store: countedStore,
      stateDirectory: join(agentDir, "state"),
      diskSessions: () => disk,
      ...(extra.sessionsDirectory === true ? { sessionsDirectory: () => join(agentDir, "sessions") } : {}),
      callerSessionId: () => caller,
      callerWorkspaceRoot: () => extra.callerWorkspaceRoot ?? process.cwd(),
      remote,
      ...(extra.callerReplyTargets === undefined ? {} : { callerReplyTargets: extra.callerReplyTargets }),
      ...(extra.callerReplySenders === undefined ? {} : { callerReplySenders: extra.callerReplySenders }),
      ...(extra.callerCause === undefined ? {} : { callerCause: extra.callerCause }),
      ...(extra.callerChainHop === undefined ? {} : { callerChainHop: extra.callerChainHop }),
      ...(extra.callerName === undefined ? {} : { callerName: extra.callerName }),
      ...(extra.env === undefined ? {} : { env: extra.env }),
      firstPromptWaitMs: extra.firstPromptWaitMs ?? 0,
      ...(extra.sameDeviceWake === undefined ? {} : { sameDeviceWake: extra.sameDeviceWake }),
      ...(extra.onUnexpected === undefined ? {} : { onUnexpected: extra.onUnexpected }),
      ...(extra.installedEngineVersion === undefined ? {} : { installedEngineVersion: extra.installedEngineVersion }),
    }
    const tools = createThreadTools(toolOptions)
    const resolveMonitorTarget = createMonitorTargetResolver(toolOptions)
    const run = async (name: ThreadToolName, args: unknown, signal?: AbortSignal): Promise<ThreadToolResult> => {
      const tool = tools.find((candidate) => candidate.name === name)
      if (tool === undefined) throw new Error(`${name} is not registered`)
      return (
        await tool.execute(`call-${Math.random()}`, args, signal, undefined, {
          sessionManager: { getSessionId: () => caller },
        } as never)
      ).details.result as ThreadToolResult
    }
    // What thread_send asks the engine's permission system for, before it runs (tools/reply-permission.ts).
    const permission = (args: Record<string, unknown>): unknown => {
      const parse = tools.find((candidate) => candidate.name === "thread_send")?.permissionParser
      if (parse === undefined) throw new Error("thread_send declares no permission parser")
      return parse(args, process.cwd())
    }
    /** The thread SDK as a script runs it, over the same host, store and account as the tools. */
    const sdk = () =>
      createThreadSdk({
        agentDir,
        cwd: toolOptions.callerWorkspaceRoot(),
        uid: 501,
        user: "tester",
        host,
        store: countedStore,
        ...(remote === undefined ? {} : { remote }),
        firstPromptWaitMs: toolOptions.firstPromptWaitMs ?? 0,
        ...(extra.onUnexpected === undefined ? {} : { onUnexpected: extra.onUnexpected }),
      })
    return {
      run,
      sdk,
      host,
      options: toolOptions,
      /** What a `monitor({type: "rpc", target})` call by the caller arms on this surface (#14294). */
      monitorTarget: async (target: string) => await resolveMonitorTarget(target, caller),
      permission,
      openSession,
      setSessionName,
      store,
      closed,
      engineRetired,
      forcedCloses,
      closeRequests,
      archived,
      interrupts,
      agentDir,
      listings: () => localListings,
      prompts: () => localPrompts,
      watchers,
      watching,
      endWatches: (reason: string) => {
        for (const end of [...ends]) end(reason)
      },
      /** A session here starting and draining what its gateway holds, as a registered control endpoint does; the ids it admitted. */
      drainAsStarted: (durableId: string) => drainCreated(durableId),
      enqueuedFor: (durableId: string) => enqueued.filter((request) => request.target_durable_id === durableId).length,
      enqueuedRequests: (durableId: string) => enqueued.filter((request) => request.target_durable_id === durableId),
    }
  }

  return { account, surface, cleanup }
}
