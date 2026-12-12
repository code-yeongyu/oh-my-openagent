import type { ThreadLocalAliasNote, ThreadToolResult } from "../contracts"
import { createRelaySessionHost, displayedThread } from "../control/relay-session-host"
import type { HostedThread, SessionHost, SessionOpenRequest } from "../control/session-host"
import { threadToolFailure } from "../errors"
import { openedResult } from "../tools/thread-row"
import {
  rowStatus,
  type AliasError,
  type AliasHolder,
  type AliasRegistry,
  type RemoteSessionRow,
  type RemoteThreadSurface,
} from "./ports"
import { accountDevices, resolveTypedDevice, targetDevice } from "../address"
import { sessionFileOf } from "./find-session"
import { aliasFailure, holderDetails, remoteAvailable } from "./remote-ops"

export type CrossTarget =
  /** `accountWide`: found through the account (an alias, or an id in the account list), so the workspace scope does not apply. */
  | { readonly kind: "local"; readonly address: string; readonly accountWide?: true }
  | { readonly kind: "remote"; readonly row: RemoteSessionRow }
  | { readonly kind: "error"; readonly result: ThreadToolResult }

const ALIASES_UNAVAILABLE: ThreadToolResult = {
  kind: "error",
  error: threadToolFailure(
    "device_unavailable",
    "Thread aliases need the account's alias registry, which this device cannot reach.",
    "Create or address the thread by its id; retry the alias later.",
  ),
}

const invalid = (message: string, next: string): ThreadToolResult => ({
  kind: "error",
  error: threadToolFailure("invalid_arguments", message, next),
})

/** What this device answers for an existing thread named to thread_create: it is live here, or its session file is here, or neither. */
export type LocalExisting =
  | { readonly kind: "live"; readonly thread: HostedThread }
  /**
   * `name`: the name the thread had, so a reopen keeps it (#14274). `cwd`: the folder its session records, which the
   * reopen names so the engine does not probe the file's path on its loop (#14296).
   */
  | {
      readonly kind: "file"
      readonly sessionPath: string
      readonly name?: string
      readonly cwd?: string
      /** The thread the file holds, as the address resolved it. */
      readonly thread?: string
      /** The thread is retired (`retired.ts`), so its reopen asks the engine to lift that (`reopenRetired`). */
      readonly retired?: true
    }
  | { readonly kind: "error"; readonly result: ThreadToolResult }

/** This device's side of placement: its name ladder, what it knows of an existing thread, and its SessionHost. */
export type LocalPlacement = {
  readonly host: SessionHost
  /**
   * The calling session's folder. A new thread this device creates with no `cwd` starts there, in its creator's scope
   * (a project folder, or the desktop's own folder for a thread with no project), never in the folder the engine
   * process happens to run in. Absent when the caller's folder is unknown.
   */
  readonly callerCwd?: string
  /** Decision 0027: the ONE resolver (local + relay address books) for an existing thread or a fork source; omitted = local only. */
  readonly locate: (address: string, operation: "open_existing" | "fork_source") => Promise<CrossTarget>
  readonly existing: (address: string) => Promise<LocalExisting>
}

/**
 * Where a thread_create lands: `open` names the SessionHost that opens it and the open's own fields (`creates` is false
 * for an existing thread's file); `done` is a refusal, or an existing thread that is live already and needs no open
 * (`deduplicated`), with the device that holds it.
 */
type OpenFields = Pick<SessionOpenRequest, "cwd" | "sessionPath" | "forkFrom" | "worktree">

/**
 * Why an alias stays the thread's name on its own device (#13104): no account holds it - the registry asks for a sign-in
 * (a desktop launch always does), this surface has no registry, or there is no remote surface at all.
 */
export type LocalAliasReason = NonNullable<ThreadLocalAliasNote["alias_unavailable"]>

export const signedOut = (error: AliasError): boolean =>
  error.code === "alias_registry_unavailable" && error.details?.reason === "sign_in"

/** `localAlias`: the alias is not account-wide; the create names the thread by it unless a name was given. */
export type CreatePlan =
  | {
      readonly kind: "open"
      readonly host: SessionHost
      readonly request: OpenFields
      readonly creates: boolean
      /** #14274: the name the existing thread had; the reopen sets it again unless a name was given. */
      readonly previousName?: string
      /** #14274 review M1: the thread a reopen opens, so its own name is no conflict when a name is given. */
      readonly reopenedId?: string
      readonly localAlias?: LocalAliasReason
    }
  | {
      readonly kind: "done"
      readonly result: ThreadToolResult
      readonly device?: string
      /** The thread the result answers, when it is live already: a create with a prompt sends it there (#14335). */
      readonly thread?: HostedThread
    }

const alreadyLive = (thread: HostedThread, device?: string): CreatePlan => ({
  kind: "done",
  result: openedResult(thread, true),
  thread,
  ...(device === undefined ? {} : { device }),
})

/**
 * thread_create under A3: an id or alias OPENS that session wherever it is (never with a device) - answered without an
 * open when it is live there already; no id and a device creates on that device; no id and no device creates on this
 * device, as before; a fork is created on its source's device. Placement is the only step that reads the device.
 */
export async function planCreate(
  remote: RemoteThreadSurface | undefined,
  value: {
    readonly thread?: string
    readonly device?: string
    readonly fork_from?: string
    readonly cwd?: string
    readonly alias?: string
  },
  local: LocalPlacement,
): Promise<CreatePlan> {
  const here = (request: OpenFields, creates: boolean): CreatePlan => ({
    kind: "open",
    host: local.host,
    request,
    creates,
  })
  const create = (host: SessionHost): CreatePlan => {
    // Another device never sees this caller's folder, so only a create here inherits it.
    const cwd = value.cwd ?? (host === local.host ? local.callerCwd : undefined)
    return { kind: "open", host, request: cwd === undefined ? {} : { cwd }, creates: true }
  }
  const openHere = async (address: string): Promise<CreatePlan> => {
    const existing = await local.existing(address)
    if (existing.kind === "error") return { kind: "done", result: existing.result }
    if (existing.kind === "live") return alreadyLive(existing.thread)
    return {
      kind: "open",
      host: local.host,
      request: {
        sessionPath: existing.sessionPath,
        ...(existing.cwd === undefined ? {} : { cwd: existing.cwd }),
        ...(existing.retired === true ? { reopenRetired: true as const } : {}),
      },
      creates: false,
      reopenedId: existing.thread,
      ...(existing.name === undefined ? {} : { previousName: existing.name }),
      ...(existing.thread === undefined ? {} : { reopenedId: existing.thread }),
    }
  }
  if (value.thread !== undefined && value.device !== undefined)
    return {
      kind: "done",
      result: invalid(
        "An existing thread is named by its id or alias only, never with a device.",
        "Drop device; the thread's device is found from the account's session list.",
      ),
    }
  if (value.thread !== undefined && value.fork_from !== undefined)
    return {
      kind: "done",
      result: invalid(
        "thread opens an existing thread; fork_from creates a new one. Pass one of them.",
        "Pass thread to open it, or fork_from to fork it.",
      ),
    }
  if (remote === undefined) {
    // No remote surface is no device service to reach the account through: never a sign-in, which nothing here read.
    if (value.device !== undefined || (value.alias !== undefined && value.thread !== undefined))
      return {
        kind: "done",
        result: {
          kind: "error",
          error: threadToolFailure(
            "device_service_unavailable",
            "Other devices and account aliases are reached through a device service, and this caller has none.",
            "Create the thread on this device without an alias, or call from where this device's device service runs.",
            { reason: "no_device_service" },
          ),
        },
      }
    if (value.thread !== undefined) return await openHere(value.thread)
    const plan =
      value.fork_from === undefined
        ? create(local.host)
        : here({ ...(value.cwd === undefined ? {} : { cwd: value.cwd }), forkFrom: value.fork_from }, true)
    return value.alias === undefined || plan.kind !== "open" ? plan : { ...plan, localAlias: "no_remote" }
  }
  // An alias no account can hold is the new thread's local name (#13104); opening an existing thread by it still needs the account.
  let localAlias: LocalAliasReason | undefined
  // The thread an open names, located once: the alias check below and the open both need it.
  let located: CrossTarget | undefined
  const locateThread = async (thread: string): Promise<CrossTarget> =>
    (located ??= await local.locate(thread, "open_existing"))
  // The holder is a session on ONE device (#14175 review L1): a copy of its session file on another device carries the
  // same durable id but is not the holder, so the device is compared too. When this device's id cannot be read the
  // open goes on and the alias claim after it still refuses a thread that is not the holder.
  const opensHolder = async (thread: string, holder: AliasHolder): Promise<boolean> => {
    if (thread === value.alias) return true
    const target = await locateThread(thread)
    if (target.kind === "error") return thread === holder.session_id
    if (target.kind === "remote")
      return (
        target.row.device === holder.device &&
        (target.row.durable_id === holder.session_id || target.row.session_id === holder.session_id)
      )
    if (target.address !== holder.session_id) return false
    const here = await accountDevices(remote.client).then(
      (devices) => devices.here,
      () => undefined,
    )
    return here === undefined || here === holder.device
  }
  const scoped = (plan: CreatePlan): CreatePlan =>
    localAlias === undefined || plan.kind !== "open" ? plan : { ...plan, localAlias }
  if (value.alias !== undefined && remote.aliases === undefined) {
    if (value.thread !== undefined) return { kind: "done", result: ALIASES_UNAVAILABLE }
    localAlias = "no_registry"
  } else if (value.alias !== undefined && remote.aliases !== undefined) {
    const held = await remote.aliases
      .resolve(value.alias)
      .catch((error: unknown): Awaited<ReturnType<AliasRegistry["resolve"]>> => ({
        kind: "error",
        error: {
          code: "alias_registry_unavailable",
          message: `The account's alias registry did not answer: ${error instanceof Error ? error.message : String(error)}.`,
          details: { reason: "resolve_failed" },
        },
      }))
    // Opening the thread that already holds the alias, by that alias, its id or any address that locates it, keeps the
    // alias it has (#12641): only another thread holding it is alias_taken.
    if (held.kind === "ok" && !(value.thread !== undefined && (await opensHolder(value.thread, held.value))))
      return {
        kind: "done",
        result: {
          kind: "error",
          error: threadToolFailure(
            "alias_taken",
            `The alias ${value.alias} is held by another thread.`,
            "Choose another alias; the holder is named in details.",
            { holder: holderDetails(held.value) },
          ),
        },
      }
    if (held.kind === "error" && held.error.code !== "alias_not_found") {
      if (value.thread !== undefined || !signedOut(held.error))
        return { kind: "done", result: aliasFailure(held.error) }
      localAlias = "sign_in"
    }
  }
  if (value.thread !== undefined) {
    const target = await locateThread(value.thread)
    if (target.kind === "error") return { kind: "done", result: target.result }
    if (target.kind === "local") return await openHere(target.address)
    // Only a row its device listed live this round is answered as already live (B's engine holds it). An ended row, or a
    // cached snapshot of a device that did not answer (#14043), is opened again from its session file, which no listing
    // row names (#14170: its path is the session's folder); an offline device refuses before anything is asked.
    if (rowStatus(target.row) === "live") return alreadyLive(displayedThread(target.row), target.row.device)
    const online = await resolveTypedDevice(remote.client, target.row.device, { exactId: true })
    if (online.kind === "error") return { kind: "done", result: online }
    const file = await sessionFileOf(remote, target.row)
    if ("result" in file) return { kind: "done", result: file.result, device: target.row.device }
    return {
      kind: "open",
      host: createRelaySessionHost(remote, target.row.device, target.row),
      request: {
        sessionPath: file.path,
        ...(file.cwd === undefined ? {} : { cwd: file.cwd }),
        ...(file.retired === true ? { reopenRetired: true as const } : {}),
      },
      creates: false,
      ...(target.row.title === "" ? {} : { previousName: target.row.title }),
      ...(target.row.durable_id === undefined || target.row.durable_id === ""
        ? {}
        : { reopenedId: target.row.durable_id }),
    }
  }
  if (value.fork_from !== undefined) {
    const source = await local.locate(value.fork_from, "fork_source")
    if (source.kind === "error") return { kind: "done", result: source.result }
    if (value.device !== undefined) {
      const wanted = await targetDevice(remote, value.device)
      if ("result" in wanted) return { kind: "done", result: wanted.result }
      if (wanted.id !== (source.kind === "remote" ? source.row.device : undefined))
        return {
          kind: "done",
          result: invalid(
            "A fork is created on the device that holds its source thread.",
            "Drop device, or fork a thread on the device you name.",
          ),
        }
    }
    // The far engine opens a fork by the id IT knows the source under: its durable id (the listing key is the relay's).
    const fork = {
      ...(value.cwd === undefined ? {} : { cwd: value.cwd }),
      forkFrom: source.kind === "remote" ? (source.row.durable_id ?? source.row.session_id) : source.address,
    }
    return scoped(
      source.kind === "remote"
        ? { kind: "open", host: createRelaySessionHost(remote, source.row.device), request: fork, creates: true }
        : here(fork, true),
    )
  }
  if (value.device === undefined) return scoped(create(local.host))
  const unavailable = await remoteAvailable(remote)
  if (unavailable !== undefined) return { kind: "done", result: unavailable }
  const target = await targetDevice(remote, value.device)
  if ("result" in target) return { kind: "done", result: target.result }
  return scoped(create(target.id === undefined ? local.host : createRelaySessionHost(remote, target.id)))
}
