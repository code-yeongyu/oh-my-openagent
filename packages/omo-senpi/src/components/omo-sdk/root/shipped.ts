import type { AccountAccess } from "../access"
import { createAccountApi, type SignInProcess } from "../account"
import { launcherSignInProcess } from "../account/sign-in-process"
import type { ConfigPorts } from "../config"
import { userHomeDir } from "@oh-my-opencode/utils/home-directory"
import { deviceServiceStateDir, deviceServiceStateDirIn } from "@oh-my-opencode/device-service-core/state-dir"
import type { CallOptions, OmoFailure } from "../contract"
import { OMO_CODE_REGISTRY } from "../contract/codes"
import { createOmoNativeProductConfig } from "../../telemetry/product-identity"
import { createDeviceServiceApi, type DeviceServiceApi, type DeviceServiceStatusPort } from "../device-service"
import { createDevicesApi, type DeviceListing } from "../devices"
import type { EnrollPorts } from "../enroll"
import type { UnexpectedPort } from "../unexpected-port"
import type { AccountRuntime } from "./account-runtime-file"
import { type EnrollRuntime, enrollRuntime } from "./enroll-runtime-file"
import type { MemberOf } from "./members"
import type { OmoPrincipal } from "../contract"
import { accountSignIn, type InProcessSignIn } from "./account-sign-in"
import { configNamespace } from "./config"
import { deviceServiceTopics } from "./device-service-topics"
import type { NamespaceServing } from "./members"
import type { CustodyLog } from "@oh-my-opencode/account-core/calls/custody-log"
import type { RuntimeFileLoaders } from "./runtime-file"
import { stoppedBy, waitSignal } from "./wait-signal"
import { endpointMembers } from "../device-service/endpoints"
import { resolveAgentHome } from "../../agent-home/resolve-agent-home"

type Env = Readonly<Record<string, string | undefined>>

// The shipped call takes its signal in the first argument; the root's call takes its input there and its wait options
// (signal, deadline_ms) in the second. A call with a second argument is the root's.
function serviceStatus(api: Pick<DeviceServiceApi, "status">): DeviceServiceApi["status"] {
  return (first?: { readonly signal?: AbortSignal }, second?: CallOptions) => {
    if (second === undefined) return api.status(first)
    const signal = waitSignal(second)
    return api.status(signal === undefined ? {} : { signal })
  }
}

// account.devices's core waits on the account service and takes neither option, so the root honours them on the answer
// (design lane ruling (A)): the caller's signal or deadline answers cancelled or timeout at once, while the read, which
// changes nothing, runs on until close() aborts it. Its late result and late rejection are both dropped here.
function answeredInTime<T>(read: () => Promise<T>): (input?: unknown, options?: CallOptions) => Promise<T> {
  return (_input, options = {}) => {
    const signal = waitSignal(options)
    if (signal === undefined) return read()
    const stopped = (): T => stoppedBy(signal) as T
    if (signal.aborted) return Promise.resolve(stopped())
    const reading = read()
    reading.catch(() => undefined)
    return Promise.race([
      reading,
      new Promise<T>((resolve) => signal.addEventListener("abort", () => resolve(stopped()), { once: true })),
    ])
  }
}

// devices.enroll answers the root's shape: the enrolled device, or a refusal whose code is enroll's own, with the step it
// stopped at and every step's receipt in details. The codes go to the caller's callback in the root's field names. The
// enroll body is its own runtime file: a file that cannot load answers the loader's refusal before anything is reached.
/** The agent session this process runs in, from the process environment: whether a 5.1 marker is set, and its id. */
export type AgentSession = { readonly marked: boolean; readonly id: string | undefined }

const invalid = (problem: string, message: string) =>
  ({
    kind: "error",
    error: {
      code: "invalid_arguments",
      message,
      next_action: OMO_CODE_REGISTRY.invalid_arguments.next_action,
      details: { problem },
    },
  }) as const

// A grant's spend is signed for the agent session that spends it (the LEAD's condition A on agent-skills#309). Under an
// agent-session marker that is the process's own PI_SESSION_ID: a caller's session must equal it, and a marker with no id
// spends nothing. With no marker (a person's or a script's root), the caller's session is signed as given, else the
// process's PI_SESSION_ID if it has one. Either refusal comes before the enroll file loads, so nothing is reached.
function devicesEnroll(
  load: ReturnType<typeof enrollRuntime>,
  ports: (defaults: Pick<EnrollRuntime, "defaultEnrollPorts">) => EnrollPorts,
  agent: AgentSession,
): MemberOf<"devices.enroll"> {
  return async (input, options = {}) => {
    const { onUserCode, grant, provider } = input
    if (input.via !== "invite" && onUserCode === undefined)
      return invalid("missing_on_user_code", "onUserCode is required unless via is invite.")
    let session = input.session
    if (grant !== undefined && agent.marked) {
      if (agent.id === undefined)
        return invalid("missing_session", "A grant is spent for this agent session, and the process names none.")
      if (session !== undefined && session !== agent.id)
        return invalid("session_not_caller", "session must be the agent session this process runs in.")
      session = agent.id
    } else if (grant !== undefined) session ??= agent.id
    const loaded = await load()
    if ("kind" in loaded) return loaded
    const signal = waitSignal(options)
    const common = {
      target: input.target,
      ...(input.deviceName === undefined ? {} : { deviceName: input.deviceName }),
      ...(signal === undefined ? {} : { signal }),
    }
    const outcome = await loaded.enrollDevice(
      input.via === "invite"
        ? {
            ...common,
            via: "invite",
            ...(grant === undefined ? {} : { grant }),
            ...(session === undefined ? {} : { session }),
            ...(provider === undefined ? {} : { provider }),
          }
        : {
            ...common,
            ...(input.replace === undefined ? {} : { replace: input.replace }),
            onUserCode: (code) =>
              onUserCode?.({
                verification_uri: code.verificationUri,
                user_code: code.userCode,
                matching_code: code.matchingCode,
                expires_at: code.expiresAt,
              }),
          },
      ports(loaded),
    )
    if (outcome.kind === "enrolled") {
      const { device, already, api, steps } = outcome
      return { kind: "ok", value: { device, already, api, steps } }
    }
    const { code, message, next_action, step, steps, details } = outcome
    return { kind: "error", error: { code, message, next_action, details: { ...details, step, steps } } }
  }
}

/**
 * The root's one device-service state dir rule, the fleet SDK transport picker's (#13597): every member that reaches the
 * device service (deviceService.status, devices.list, the threads' remote surface) reads the same one. A root given an
 * environment reaches the service that environment names (its state dir, else its home), never this process's own home;
 * one given neither env nor home reads this process's home; one with an env and no home has no device service (#15214).
 */
export const rootStateDir = (env: Env, envGiven: boolean, home: string | undefined) => (): string | undefined =>
  !envGiven && home === undefined
    ? deviceServiceStateDir(process.platform, env, userHomeDir())
    : deviceServiceStateDirIn(process.platform, env, home)

// The four namespaces the omo SDK shipped (OMO_SDK_ROOT), served by the root as they are: the shipped surface is the
// root itself, extended, so these members keep their signatures, results and close().
export function shippedNamespaces(options: {
  readonly access: AccountAccess
  readonly env: Env
  /** The root's device-service state dir (rootStateDir); undefined when the root has no device service. */
  readonly stateDir: () => string | undefined
  readonly cwd: string
  readonly home?: string
  readonly agentDir?: string
  readonly signInProcess?: SignInProcess
  readonly deviceServiceStatus?: DeviceServiceStatusPort
  readonly remoteTimers?: DeviceListing["timers"]
  readonly configPorts?: ConfigPorts
  readonly loadConfigRuntime?: RuntimeFileLoaders["loadConfigRuntime"]
  readonly enrollPorts?: Partial<Omit<EnrollPorts, "origin">>
  readonly loadEnrollRuntime?: RuntimeFileLoaders["loadEnrollRuntime"]
  readonly loadTopicsRuntime?: RuntimeFileLoaders["loadTopicsRuntime"]
  readonly onUnexpected?: UnexpectedPort
  readonly principal: OmoPrincipal
  readonly signIn?: InProcessSignIn
  readonly custody: CustodyLog
  /** The root's one account runtime file loader (design amendment 36): whoami's body and B4's table. */
  readonly accountFile: () => Promise<AccountRuntime | OmoFailure>
  /** The agent session this process runs in, read from the process environment, never from a caller. */
  readonly agentSession?: AgentSession
}): NamespaceServing {
  const { accountFile } = options
  const account = createAccountApi(
    options.access,
    { process: options.signInProcess ?? launcherSignInProcess(options.env["OMO_BIN"]), env: options.env },
    accountFile,
  )
  const { stateDir } = options
  const devices = createDevicesApi(options.access, {
    stateDir,
    ...(options.remoteTimers === undefined ? {} : { timers: options.remoteTimers }),
  })
  const deviceService = createDeviceServiceApi({
    stateDir,
    ...(options.deviceServiceStatus === undefined ? {} : { status: options.deviceServiceStatus }),
  })
  const topics = deviceServiceTopics({
    stateDir,
    version: createOmoNativeProductConfig().packageVersion,
    ...(options.remoteTimers === undefined ? {} : { timers: options.remoteTimers }),
    ...(options.loadTopicsRuntime === undefined ? {} : { loadTopicsRuntime: options.loadTopicsRuntime }),
    ...(options.onUnexpected === undefined ? {} : { onUnexpected: options.onUnexpected }),
  })
  const endpoints = endpointMembers({
    stateDir,
    ...(options.remoteTimers === undefined ? {} : { timers: options.remoteTimers }),
    agentDir: () =>
      options.agentDir ??
      resolveAgentHome({
        env: options.env,
        ...(options.home === undefined ? {} : { homeDir: options.home }),
      }),
  })
  let enrollPorts: EnrollPorts | undefined
  // One loader for the enroll row: devices.enroll and devices.revoke both take their body from it.
  const loadEnroll = enrollRuntime(options.loadEnrollRuntime, options.onUnexpected)
  const enroll = devicesEnroll(
    loadEnroll,
    (loaded) =>
      (enrollPorts ??= {
        ...loaded.defaultEnrollPorts({
          access: options.access,
          env: options.env,
          ...(options.home === undefined ? {} : { home: options.home }),
        }),
        ...options.enrollPorts,
      }),
    options.agentSession ?? { marked: false, id: undefined },
  )
  const config = configNamespace({
    cwd: options.cwd,
    env: options.env,
    ...(options.configPorts === undefined ? {} : { ports: options.configPorts }),
    ...(options.onUnexpected === undefined ? {} : { onUnexpected: options.onUnexpected }),
    ...(options.loadConfigRuntime === undefined ? {} : { loadConfigRuntime: options.loadConfigRuntime }),
  })
  return {
    members: {
      "account.whoami": account.whoami,
      "account.devices": answeredInTime(account.devices),
      "account.signIn": accountSignIn(account, {
        access: options.access,
        principal: options.principal,
        custody: options.custody,
        accountFile,
        ...(options.signIn === undefined ? {} : { inProcess: options.signIn }),
      }),
      // A probe that the sign-in call exists (first-party design 6.4), as `omo account sign-in --check` is: it touches nothing.
      "account.signInCheck": async () => ({ kind: "ok", value: { ready: true } }),
      "devices.list": devices.list,
      "devices.enroll": enroll,
      "devices.rename": (input: Parameters<typeof devices.rename>[0], callOptions?: CallOptions) => {
        const signal = callOptions === undefined ? undefined : waitSignal(callOptions, options.remoteTimers)
        return devices.rename(input, signal === undefined ? {} : { signal })
      },
      "devices.revoke": async (input, callOptions = {}) => {
        const loaded = await loadEnroll()
        if ("kind" in loaded) return loaded
        const answer = await loaded.devicesRevoke(options.access)(input, waitSignal(callOptions))
        if (answer.kind === "ok") return answer
        const { error } = answer
        if ("next_action" in error) return { kind: "error", error }
        return { kind: "error", error: { ...error, next_action: OMO_CODE_REGISTRY[error.code].next_action } }
      },
      "deviceService.status": serviceStatus(deviceService),
      "deviceService.topics.send": topics.send,
      "deviceService.topics.subscribe": topics.subscribe,
      "deviceService.endpoints": endpoints.endpoints,
      "deviceService.unregisterEndpoint": endpoints.unregisterEndpoint,
      "config.status": config.status,
      "config.explain": config.explain,
      "config.check": config.check,
      "config.modelSwaps": config.modelSwaps,
      "config.edit": config.edit,
      "config.revert": config.revert,
    },
    legacy: ["account.signIn"],
    close: () => {
      options.access.close()
      topics.close()
    },
  }
}
