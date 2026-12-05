import { createAccountAccess } from "./access"
import type { OmoSdk, OmoSdkOptions } from "./options"
import { accountNamespace, fileCustodyLog, rootCustodyLog } from "./root/account"
import { accountRuntime } from "./root/account-runtime-file"
import { custodyRuntime } from "./root/custody-runtime-file"
import type { InProcessSignIn } from "./root/account-sign-in"
import type { OmoPrincipal } from "./contract"
import { assembleRoot } from "./root/assemble"
import { agentGates, connectorCreateGate } from "./root/agent-gate"
import { agentMarkerSet } from "./terminal-check/agent-markers"
import { boundaryRefusals } from "./root/authority"
import { rootPrincipal } from "./root-principal"
import { type CoreLoaders, LAUNCHER_NAMESPACES, type NamespaceServing } from "./root/members"
import { rootStateDir, shippedNamespaces } from "./root/shipped"
import { createOmoNativeProductConfig } from "../telemetry/product-identity"
import type { RuntimeFileLoaders } from "./root/runtime-file"
import { threadsServing } from "./thread-assembly"
import { loadedThreadCall } from "./root/thread-runtime-file"

/**
 * What only the entry that ships the launcher library sets; never part of the public options (design 4.1). Each lazily
 * loaded runtime file has its loader, named after its row (absent, its import-map specifier); the non-disclosure scan
 * drives their failures.
 */
export type OmoSdkAssembly = {
  readonly cores?: CoreLoaders
  /** The sign-in run in this process with the launcher's own dependencies; absent, the shipped launcher child. */
  readonly signIn?: InProcessSignIn
  /** The process environment the agent-session gate reads its markers from; a public entry passes its own. */
  readonly markerEnv?: Readonly<Record<string, string | undefined>>
} & RuntimeFileLoaders

/**
 * What a public entry never takes from its caller (security design 3, 4.2): the launcher-side cores, the ports a call reads
 * its session and stores through, and the principal, which a public root always takes as its default. A root with other
 * ports or another principal is built only through `assembleOmoSdk`, which no public entry exposes.
 */
export function refuseCallerOptions(options: object): void {
  if (Object.hasOwn(options, "cores"))
    throw new TypeError("createOmoSdk: cores is set by the entry that ships the launcher library, not by a caller")
  if (Object.hasOwn(options, "ports")) throw new TypeError("createOmoSdk: ports are this package's own, not a caller's")
  if (Object.hasOwn(options, "principal"))
    throw new TypeError("createOmoSdk: the principal is the root's default, not a caller's")
}

// Architecture, not a guard (security design 2.4): a loader adds a namespace whose core this package cannot import, and a
// caller in the same process could reach any core anyway; refusing a built-in namespace keeps one core per domain.
function assertLauncherCores(cores: CoreLoaders): void {
  const builtIn = Object.keys(cores).filter((name) => !(LAUNCHER_NAMESPACES as readonly string[]).includes(name))
  if (builtIn.length > 0)
    throw new TypeError(
      `createOmoSdk: cores may only add ${LAUNCHER_NAMESPACES.join(", ")}; ${builtIn.join(", ")} ${builtIn.length === 1 ? "is" : "are"} served by the SDK itself`,
    )
}

// The facts the matrix's "origin" line (security design 4.2) is conditioned on: the caller changes the account service
// origin through `api` or through `accounts` (review of #14983 at 699c480398, LOW 1). The environment the root is built
// with is the configured origin, which a session's call uses (the line's own note).
const originFacts = (options: OmoSdkOptions): OmoSdkOptions & { readonly api?: string } => {
  const api = options.api ?? options.accounts
  return api === undefined ? options : { ...options, api }
}

// Whether the caller, not this process, chose the account service origin: through api or accounts, or through an env
// whose service variables differ from the process environment's.
const ORIGIN_VARIABLES = ["OMO_SERVICE_API_URL", "OMO_SERVICE_ACCOUNTS_URL"] as const
const callerOrigin = (options: OmoSdkOptions, processEnv: Readonly<Record<string, string | undefined>>): boolean =>
  options.api !== undefined ||
  options.accounts !== undefined ||
  (options.env !== undefined && ORIGIN_VARIABLES.some((name) => options.env?.[name] !== processEnv[name]))

/** The root over this package's cores and the launcher-side cores the shipping entry supplies. Building it opens nothing. */
export function assembleOmoSdk(options: OmoSdkOptions, assembly: OmoSdkAssembly): OmoSdk {
  // With no remote port of the caller's, the threads reach the account's other devices through the service stateDir names,
  // signed in through this root's own access (#15689); the surface itself is built in the thread runtime file.
  return assemble(options, assembly, ({ env, cwd, principal, access, stateDir }) => [
    {
      ...threadsServing(options, env, cwd, principal, true, assembly, {
        version: createOmoNativeProductConfig().packageVersion,
        origin: access.origin,
        signedIn: access.signedIn,
        stateDir,
      }),
      ...(principal.kind !== "script" ? {} : foreignServing(assembly.markerEnv?.OMO_SDK_FAP_CONFIG, cwd)),
    },
  ])
}

function foreignServing(config: string | undefined, cwd: string): Pick<NamespaceServing, "foreignCall"> {
  let opened: import("./fap/types").ForeignCall | undefined
  return {
    foreignCall: (...args) => loadedThreadCall((ops) => (opened ??= ops.delegation(config, cwd))(...args)),
  }
}

/**
 * omo-ai/sdk's root (#15641): the members its published type names (the shipped surface and the launcher cores), without
 * the thread namespace, so a script's bundle does not carry the thread graph. A thread call answers not_implemented there.
 */
export function assembleScriptOmoSdk(options: OmoSdkOptions, assembly: OmoSdkAssembly): OmoSdk {
  return assemble(options, assembly, () => [])
}

// The namespaces beside the shipped surface come in as a function, so the script root's bundle never reaches theirs.
type MoreServings = (at: {
  readonly env: Readonly<Record<string, string | undefined>>
  readonly cwd: string
  readonly principal: OmoPrincipal
  readonly access: ReturnType<typeof createAccountAccess>
  readonly stateDir: ReturnType<typeof rootStateDir>
}) => readonly NamespaceServing[]

function assemble(options: OmoSdkOptions, assembly: OmoSdkAssembly, more: MoreServings): OmoSdk {
  const given = options.env ?? process.env
  const env = options.accounts === undefined ? given : { ...given, OMO_SERVICE_ACCOUNTS_URL: options.accounts }
  const cwd = options.cwd ?? process.cwd()
  const ports = options.ports ?? {}
  const cores = assembly.cores ?? {}
  const markerEnv = assembly.markerEnv ?? {}
  assertLauncherCores(cores)
  const principal = rootPrincipal(options)
  const access = createAccountAccess({ ...(options.api === undefined ? {} : { api: options.api }), env, cwd, ports })
  // One loader of the account runtime file (design amendment 36) for the custody log, the account calls, whoami and B4.
  const accountFile = accountRuntime(assembly.loadAccountRuntime, ports.onUnexpected)
  const custody = ports.custody ?? rootCustodyLog(principal, fileCustodyLog(accountFile))
  const stateDir = rootStateDir(env, options.env !== undefined, options.home)
  const shipped = shippedNamespaces({
    access,
    custody,
    accountFile,
    env,
    stateDir,
    cwd,
    ...(options.home === undefined ? {} : { home: options.home }),
    ...(options.agentDir === undefined ? {} : { agentDir: options.agentDir }),
    ...(ports.signInProcess === undefined ? {} : { signInProcess: ports.signInProcess }),
    ...(ports.deviceServiceStatus === undefined ? {} : { deviceServiceStatus: ports.deviceServiceStatus }),
    ...(ports.remoteTimers === undefined ? {} : { remoteTimers: ports.remoteTimers }),
    ...(ports.enroll === undefined ? {} : { enrollPorts: ports.enroll }),
    ...(assembly.loadEnrollRuntime === undefined ? {} : { loadEnrollRuntime: assembly.loadEnrollRuntime }),
    ...(assembly.loadTopicsRuntime === undefined ? {} : { loadTopicsRuntime: assembly.loadTopicsRuntime }),
    ...(ports.onUnexpected === undefined ? {} : { onUnexpected: ports.onUnexpected }),
    principal,
    ...(assembly.signIn === undefined ? {} : { signIn: assembly.signIn }),
    agentSession: { marked: agentMarkerSet(markerEnv), id: markerEnv["PI_SESSION_ID"] },
    ...(assembly.loadConfigRuntime === undefined ? {} : { loadConfigRuntime: assembly.loadConfigRuntime }),
    configPorts: {
      ...(ports.engineVersion === undefined ? {} : { engineVersion: ports.engineVersion }),
      ...(ports.currentSession === undefined ? {} : { currentSession: ports.currentSession }),
      ...(ports.fileSystem === undefined ? {} : { fileSystem: ports.fileSystem }),
      ...(ports.desktopLaunch === undefined ? {} : { desktopLaunch: ports.desktopLaunch }),
    },
  })
  const account = accountNamespace({
    access,
    custody,
    env,
    cwd,
    ...(ports.accountStore === undefined ? {} : { store: ports.accountStore }),
    load: accountFile,
    loadCustody: custodyRuntime(assembly.loadCustodyRuntime, ports.onUnexpected),
  })
  const root = assembleRoot(
    [shipped, account, ...more({ env, cwd, principal, access, stateDir })],
    cores,
    {
      env,
      cwd,
      ...(options.home === undefined ? {} : { home: options.home }),
      principal,
    },
    boundaryRefusals(principal, originFacts(options)),
    connectorCreateGate(
      principal,
      ports.remote?.permissionPreset,
      agentGates(markerEnv, { callerOrigin: callerOrigin(options, markerEnv) }),
    ),
  )
  // The shipped serving placed the shipped API objects' own functions at these keys, so the tree is that surface too.
  return root as OmoSdk
}
