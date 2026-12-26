import { existsSync } from "node:fs"

import {
  type AccountShowResult,
  accountStateNotice,
  classifyAccountShow,
  connectLocalService,
  type DeviceService,
  deviceServiceEndpointPath,
  deviceServiceStateDir,
  exitCodeOf,
  LocalApiError,
  SESSION_ROW_STATES,
  type SessionRowState,
  type SessionsListFilter,
  type LocalSessions,
  personSurface,
  type RemoteClient,
  type RemoteFailure,
  remoteClientForPerson,
} from "../omo-senpi/src/components/remote/index"
import { readAccountInProcess } from "./account-show"
import type { LocalStatus } from "./remote-cold-wake"
import packageJson from "./package.json" with { type: "json" }
import { escapeForDisplay } from "@oh-my-opencode/utils/escape-for-display"
import { REMOTE_EXIT, UsageError } from "./remote-exit"
import {
  candidateLines,
  controlLines,
  deviceLines,
  localRows,
  sessionLines,
  statusLines,
  wakeLines,
} from "./remote-render"
import { isSessionVerb, parseSession, type SessionArgs } from "./remote-session-args"
import { type PersonRemote, runSession } from "./remote-session-verbs"
import { AFTER_LOGIN_FLAG } from "./remote-verbs"

// The `omo remote` verbs whose whole call path is the account read plus this device's local API (omo#13440): argument
// parsing, the account notice, the connection, and each verb's body. `remote-cli.ts` keeps usage, `bootstrap` (a
// download) and `attach` (the engine) and delegates the rest here; nothing in this module reaches the network.

/** What the person client is built from (its factory's deps: the device service SDK's connection and attach). */
type PersonDeps = Parameters<typeof remoteClientForPerson>[0]

type WindowsTaskState = "enabled" | "disabled" | "missing" | "unknown"

type PendingDeviceServiceUpdate = {
  readonly downloadedVersion: string
  readonly runningVersion: string
  readonly status?: string
  readonly reason?: string
}

export interface RemoteCommandDependencies {
  /** `omo account show`: the first bootstrap step; nothing else runs unless it reports signed in. */
  readonly accountShow: () => Promise<AccountShowResult>
  readonly stateDir: string
  readonly connect: () => Promise<DeviceService>
  /**
   * The person's remote client (design v8-core r2, L2): the read verbs make exactly one member call on it. The person
   * client over `stateDir` by default. Test seam.
   */
  readonly client?: () => RemoteClient
  /** This device's operator endpoint for the person client (its own sessions in `sessions`); remote-cli loads it. */
  readonly localSessions?: () => Promise<LocalSessions>
  readonly now: () => number
  /** This omo's version, as its device-service connections announce it. */
  readonly version?: string
  /** The clock the person client's deadlines run on (a waiting send's --timeout among them); real timers by default. */
  readonly timers?: PersonDeps["timers"]
  readonly output: (line: string) => void
  /** Text as it arrives, with no line ending added: `send` streams the answer through it. */
  readonly write: (text: string) => void
  readonly error: (line: string) => void
  /** The mode `open` names when no --permission-preset is given; this device's engine settings by default. Test seam. */
  readonly localPermissionPreset?: () => string
  /**
   * Where this omo's staged plugin payload lives (`<root>/plugin/extensions/` holds the gateway store's worker sidecar):
   * the npm package root by default; the compiled binary passes its provisioned runtime directory, because its own
   * module paths sit inside the executable and resolve to nothing on disk.
   */
  readonly packageRoot?: string
  /** Only a successful status response displays the service manager's local units (omo#13594, #17143). */
  readonly readLocalUnits?: () => Promise<LocalStatus | undefined>
  /** `status` failure only: the device service instance's Windows task state; test seam (omo#16122). */
  readonly windowsTaskState?: () => WindowsTaskState
  /** `status` failure only: the command that re-enables the disabled Windows task, from device-service-core (omo#16122). */
  readonly windowsTaskEnableCommand?: string
  /** `status` only: reads a downloaded device-service version newer than running (omo#16139). */
  readonly readPendingUpdate?: (stateDir: string, runningVersion: string) => PendingDeviceServiceUpdate | undefined
  /** `send <target> -`: the message text from stdin; this process's stdin by default. Test seam (omo#13905). */
  readonly readStdin?: () => Promise<string>
}

/** This device's real account read, local API and stdio: every dependency the local verbs need. */
export function localRemoteDependencies(
  packageRoot?: string,
  machineDevice?: Parameters<typeof readAccountInProcess>[2],
): RemoteCommandDependencies {
  const stateDir = deviceServiceStateDir()
  const error = (line: string) => process.stderr.write(`${escapeForDisplay(line, { keepLineFeeds: true })}\n`)
  return {
    accountShow: () => readAccountInProcess(error, undefined, machineDevice),
    stateDir,
    ...(packageRoot === undefined ? {} : { packageRoot }),
    version: packageJson.version,
    connect: () => connectLocalService({ version: packageJson.version, stateDir }),
    now: () => Date.now(),
    // Machine-readable output (--json) passes through unchanged; human lines are escaped where they are built.
    output: (line) => process.stdout.write(`${line}\n`),
    // The streamed reply text of a human run (never --json) takes the display escaping.
    write: (text) => process.stdout.write(escapeForDisplay(text, { keepLineFeeds: true })),
    error,
  }
}

/** The person at this terminal, over this device's service: the one client every verb uses. */
const personClient = (
  dependencies: RemoteCommandDependencies,
  extra: Partial<Pick<PersonDeps, "connect" | "serveAttach">> = {},
): RemoteClient =>
  remoteClientForPerson({
    version: packageJson.version,
    stateDir: dependencies.stateDir,
    connect: () => dependencies.connect(),
    localSessions: dependencies.localSessions,
    ...(dependencies.timers === undefined ? {} : { timers: dependencies.timers }),
    ...extra,
  })

/**
 * The command's one device-service connection, lent to its remote client: the client's members ride it, and the client's
 * close() leaves it open for the command, which closes it itself.
 */
const borrowedService = (service: DeviceService): DeviceService =>
  new Proxy(service, {
    get: (target, key) => {
      if (key === "close") return () => undefined
      const value: unknown = Reflect.get(target, key, target)
      return typeof value === "function" ? value.bind(target) : value
    },
  })

/**
 * The person's remote over the verb's connection (#13414 4c-2): the person client on it, and that client's thread surface
 * for the one address resolver. `close` releases both and leaves the connection to the command.
 */
export function personRemoteOn(
  dependencies: RemoteCommandDependencies,
  service: DeviceService,
  extra: Partial<Pick<PersonDeps, "serveAttach">> = {},
): PersonRemote & { readonly close: () => Promise<void> } {
  const client = (
    dependencies.client ??
    (() => personClient(dependencies, { connect: async () => borrowedService(service), ...extra }))
  )()
  const surface = personSurface(client, packageJson.version)
  return {
    client,
    surface,
    close: async () => {
      // The port owns its attach pool (#14074): closing it clears the pool's timers and closes only what it dialed.
      await surface.sessions.close?.()
      client.close()
    },
  }
}

const CONTROL_VALUES = ["on", "off"] as const
type ControlValue = (typeof CONTROL_VALUES)[number]
const isControlValue = (value: string | undefined): value is ControlValue => CONTROL_VALUES.some((v) => v === value)

// omo#13037 A7.2.5: the wake switch also takes "default", which removes the stored value.
const WAKE_VALUES = ["on", "off", "default"] as const
type WakeValue = (typeof WAKE_VALUES)[number]
const isWakeValue = (value: string | undefined): value is WakeValue => WAKE_VALUES.some((v) => v === value)
const storedWake = (value: WakeValue): boolean | null => (value === "default" ? null : value === "on")

export type Parsed = {
  readonly command: string
  readonly json: boolean
  readonly filter: SessionsListFilter
  readonly control: ControlValue | undefined
  readonly wake?: WakeValue
  readonly session?: SessionArgs
  /** `enable` only: started by `omo login`, so an opt-out recorded meanwhile wins (remote-verbs.ts). */
  readonly afterLogin?: true
}

const isRowState = (value: string): value is SessionRowState =>
  (SESSION_ROW_STATES as readonly string[]).includes(value)

export function parse(args: readonly string[]): Parsed {
  const [command = "", ...rest] = args
  if (isSessionVerb(command)) return { command, filter: {}, control: undefined, ...parseSession(command, rest) }
  let json = false
  const filter: { device?: string; project?: string; state?: SessionRowState } = {}
  let control: ControlValue | undefined
  let wake: WakeValue | undefined
  let afterLogin = false
  for (let index = 0; index < rest.length; index++) {
    const flag = rest[index]
    if (flag === "--json") {
      json = true
      continue
    }
    if (command === "enable" && flag === AFTER_LOGIN_FLAG) {
      afterLogin = true
      continue
    }
    if (command === "control") {
      if (control !== undefined || !isControlValue(flag))
        throw new UsageError("omo remote control: the value is on or off")
      control = flag
      continue
    }
    if (command === "wake") {
      if (wake !== undefined || !isWakeValue(flag))
        throw new UsageError("omo remote wake: the value is on, off or default")
      wake = flag
      continue
    }
    if (command !== "sessions" || (flag !== "--device" && flag !== "--project" && flag !== "--state"))
      throw new UsageError(`omo remote ${command}: unknown argument ${flag}`)
    const value = rest[++index]
    if (value === undefined || value === "") throw new UsageError(`omo remote sessions: ${flag} needs a value`)
    if (flag === "--device") filter.device = value
    else if (flag === "--project") filter.project = value
    else if (isRowState(value)) filter.state = value
    else throw new UsageError(`omo remote sessions: --state is one of ${SESSION_ROW_STATES.join(", ")}`)
  }
  return {
    command,
    json,
    filter,
    control,
    ...(wake === undefined ? {} : { wake }),
    ...(afterLogin ? { afterLogin: true } : {}),
  }
}

async function runOn(service: DeviceService, parsed: Parsed, dependencies: RemoteCommandDependencies): Promise<number> {
  switch (parsed.command) {
    case "open":
    case "send":
    case "model":
    case "interrupt":
    case "close": {
      if (parsed.session === undefined) throw new UsageError(`omo remote ${parsed.command}: arguments were not parsed`)
      const remote = personRemoteOn(dependencies, service)
      try {
        return await runSession(remote, parsed.session, parsed.json, dependencies)
      } finally {
        await remote.close()
      }
    }
    default:
      throw new UsageError(
        parsed.command === "" ? "omo remote: a command is required" : `omo remote: unknown command ${parsed.command}`,
      )
  }
}

// A stopped service: its socket is gone (POSIX) or its TCP endpoint refuses (Windows keeps endpoint.json).
const isServiceStopped = (error: unknown): boolean =>
  (error instanceof Error &&
    "code" in error &&
    ["ENOENT", "ECONNREFUSED", "ECONNRESET"].includes(String(error.code))) ||
  (error instanceof LocalApiError && error.code === "handshake_timeout")

type Answer<T> = { readonly kind: "ok"; readonly value: T } | RemoteFailure

// The read verbs (design v8-core r2, 4c-1; Appendix A): each is ONE member call on the person client, and --json prints
// that call's value as is.
const READ_VERBS: ReadonlySet<string> = new Set(["status", "devices", "sessions", "disable", "control", "wake"])

async function runRead(client: RemoteClient, parsed: Parsed, dependencies: RemoteCommandDependencies): Promise<number> {
  const show = <T>(
    answer: Answer<T>,
    human: (value: T) => readonly string[],
    json: (value: T) => unknown = (v) => v,
  ) => {
    if (answer.kind === "error") return renderFailure(dependencies, answer, parsed.json)
    if (parsed.json) dependencies.output(JSON.stringify(json(answer.value)))
    else for (const line of human(answer.value)) dependencies.output(line)
    return REMOTE_EXIT.ok
  }
  const now = dependencies.now()
  switch (parsed.command) {
    case "status": {
      const answer = await client.service.status()
      const local = answer.kind === "ok" ? await dependencies.readLocalUnits?.() : undefined
      return show(
        answer,
        (status) => {
          const pending = dependencies.readPendingUpdate?.(dependencies.stateDir, status.service_version)
          const extra: (readonly [string, string])[] = [
            ...(local === undefined ? [] : localRows(local)),
            ...(pending === undefined
              ? []
              : [
                  [
                    "Update",
                    `${pending.downloadedVersion} downloaded (running ${pending.runningVersion}${pending.reason === undefined ? "" : `; ${pending.reason}`}; run omo remote bootstrap to apply)`,
                  ] as const,
                ]),
          ]
          return statusLines(status, status.service_version, extra)
        },
        (status) => {
          const pending = dependencies.readPendingUpdate?.(dependencies.stateDir, status.service_version)
          return {
            ...status,
            ...(local === undefined ? {} : { local }),
            ...(pending === undefined
              ? {}
              : {
                  pending_update: {
                    downloaded_version: pending.downloadedVersion,
                    running_version: pending.runningVersion,
                    ...(pending.status === undefined ? {} : { status: pending.status }),
                    ...(pending.reason === undefined ? {} : { reason: pending.reason }),
                  },
                }),
          }
        },
      )
    }
    case "devices":
      return show(await client.devices.list(), (devices) => deviceLines(devices, now))
    case "sessions": {
      const listed = await client.sessions.list(parsed.filter)
      // A typo in --device and a device with no sessions both used to list nothing: the client names the unknown device.
      // An ambiguous one is a typed failure like any other: renderFailure prints its candidates (#14305).
      if (listed.kind === "error" && listed.code === "not_found" && listed.details?.["kind"] === "device") {
        dependencies.error(
          escapeForDisplay(
            `omo remote sessions: no device ${parsed.filter.device} on this account (see omo remote devices)`,
          ),
        )
        return REMOTE_EXIT.usage
      }
      return show(listed, (listing) => sessionLines(listing, now))
    }
    case "disable":
      return show(await client.service.setEnabled(false), ({ enabled }) => [
        `Remote sessions are ${enabled ? "on" : "off"} for this device.`,
      ])
    case "wake":
      return show(
        parsed.wake === undefined ? await client.service.wake() : await client.service.setWake(storedWake(parsed.wake)),
        wakeLines,
      )
    default:
      return show(
        parsed.control === undefined
          ? await client.service.control()
          : await client.service.setControl(parsed.control === "on"),
        (state) => controlLines(state, now),
      )
  }
}

const NOT_RUNNING = "The OmO device service is not running on this device."

// A next action names an SDK member (B1, R7); the CLI shows the verb that runs it.
const VERB_OF_MEMBER: Readonly<Record<string, string>> = {
  "service.status": "omo remote status",
  "devices.list": "omo remote devices",
  "sessions.list": "omo remote sessions",
}
const withVerbs = (text: string): string =>
  text.replace(/\b(service\.status|devices\.list|sessions\.list)\b/g, (member) => VERB_OF_MEMBER[member] ?? member)

/** A typed failure of the person client, printed for a person; --json also prints it as is on stdout. */
function renderFailure(dependencies: RemoteCommandDependencies, failure: RemoteFailure, json: boolean): number {
  if (json) dependencies.output(JSON.stringify(failure))
  const details = failure.details ?? {}
  const notRunningNotice = () =>
    dependencies.windowsTaskEnableCommand !== undefined && dependencies.windowsTaskState?.() === "disabled"
      ? `The OmO device service's scheduled task is disabled. Re-enable it with: ${dependencies.windowsTaskEnableCommand}`
      : NOT_RUNNING
  if (failure.code === "device_unavailable" && details["reason"] === "service_not_installed") {
    dependencies.error(
      existsSync(dependencies.stateDir)
        ? notRunningNotice()
        : "The OmO device service is not set up on this device. Install the OmO desktop app to set it up.",
    )
    return REMOTE_EXIT.unavailable
  }
  // The client tags a failure of the connection itself with phase "connect" (the service is not running); a failure
  // inside a member after a good connect keeps its own message below.
  if (failure.code === "device_unavailable" && details["phase"] === "connect") {
    dependencies.error(notRunningNotice())
    return REMOTE_EXIT.unavailable
  }
  // Two wake causes, two answers: this build carries no wake switch yet (no update of the service enables it), or the
  // device service is older than the release that carries it (updating does).
  if (failure.code === "unsupported" && details["feature"] === "wake") {
    dependencies.error(
      details["reason"] === "not_in_build"
        ? "This build of OmO does not carry the wake switch yet."
        : "The OmO device service on this device cannot wake sessions for other devices yet. Update OmO, then try again.",
    )
    return REMOTE_EXIT.unavailable
  }
  if (failure.code === "unsupported" && details["feature"] === "control") {
    dependencies.error(
      "The OmO device service on this device does not have remote control yet. Update OmO, then try again.",
    )
    return REMOTE_EXIT.unavailable
  }
  dependencies.error(escapeForDisplay(`omo remote: ${failure.message}`))
  dependencies.error(escapeForDisplay(withVerbs(failure.next_action)))
  for (const line of candidateLines(failure)) dependencies.error(line)
  return exitCodeOf(failure)
}

/** Runs one parsed local verb: the account notice, then the read verb on the person client or the verb's connection. */
export async function runLocalRemoteVerb(dependencies: RemoteCommandDependencies, parsed: Parsed): Promise<number> {
  const signedOut = await accountNotice(dependencies, parsed.json)
  if (signedOut !== undefined) return signedOut
  if (READ_VERBS.has(parsed.command)) {
    const client = (dependencies.client ?? (() => personClient(dependencies)))()
    try {
      return await runRead(client, parsed, dependencies)
    } finally {
      client.close()
    }
  }
  const service = await connectVerb(dependencies)
  if (typeof service === "number") return service
  try {
    return await runOn(service, parsed, dependencies)
  } catch (error) {
    return reportFailure(dependencies, error)
  } finally {
    service.close()
  }
}

/**
 * The verb's own device-service connection, or the exit code that says why there is none: not set up, not running (no
 * endpoint, or a connection the stopped service refuses), or the connect's own failure.
 */
export async function connectVerb(dependencies: RemoteCommandDependencies): Promise<DeviceService | number> {
  if (!existsSync(dependencies.stateDir)) {
    dependencies.error("The OmO device service is not set up on this device. Install the OmO desktop app to set it up.")
    return REMOTE_EXIT.unavailable
  }
  if (!existsSync(deviceServiceEndpointPath(dependencies.stateDir))) {
    dependencies.error(NOT_RUNNING)
    return REMOTE_EXIT.unavailable
  }
  try {
    return await dependencies.connect()
  } catch (error) {
    if (!isServiceStopped(error)) return reportFailure(dependencies, error)
    dependencies.error(NOT_RUNNING)
    return REMOTE_EXIT.unavailable
  }
}

export async function accountNotice(
  dependencies: RemoteCommandDependencies,
  json = false,
): Promise<number | undefined> {
  const state = classifyAccountShow(await dependencies.accountShow())
  const notice = accountStateNotice(state)
  if (notice === undefined) return undefined
  if (json) {
    // Design ruling on #15181 (SDK design coordinator r2): under --json a bootstrap refusal prints the client's
    // own failure shape on stdout so a script gets something parseable; the exit stays REMOTE_EXIT.unavailable.
    dependencies.output(
      JSON.stringify({
        kind: "error",
        code: "host_unavailable",
        message: notice,
        next_action: "sign this device in to OmO, then retry",
        details: { reason: state.kind },
      }),
    )
    return REMOTE_EXIT.unavailable
  }
  dependencies.error(notice)
  return REMOTE_EXIT.unavailable
}

export function reportFailure(dependencies: RemoteCommandDependencies, error: unknown): number {
  if (error instanceof LocalApiError) {
    dependencies.error(escapeForDisplay(`omo remote: ${error.reason}`))
    if (error.action) dependencies.error(escapeForDisplay(error.action))
    return REMOTE_EXIT.failed
  }
  dependencies.error(
    error instanceof Error ? escapeForDisplay(`omo remote: ${error.message}`) : "omo remote: the operation failed",
  )
  return REMOTE_EXIT.failed
}
