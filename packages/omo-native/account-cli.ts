import { createCredentialStore, type CredentialStore, INTERACTIVE_READ_WAIT } from "../account-core/src/keystore"
import { serviceAccountsOpen } from "../account-core/src/accounts-gate"
import { accountSignIn, type SignInRequest } from "../account-core/src/calls/sign-in"
import { retireSyncPinOnDiscard } from "../account-core/src/sync-pin-retire"
import { type BackgroundSetup, readBackgroundSetup } from "../device-service-core/src/background-setup.ts"
import { deviceServiceStateDir } from "../device-service-core/src/state-dir.ts"
import { resolveMemoryRoot } from "../memory-core/src/identity/layout"
import { syncPinDir } from "../memory-core/src/sync/pin-dir"
import { type Credentials, credentialSchema, serviceOrigin } from "../account-core/src/protocol"
import { registerHelperCandidates } from "../account-core/src/keychain-helper/darwin-backend"
import {
  type BeforeKeysDiscarded,
  createSession,
  type DeviceServiceHandoff,
  type Session,
} from "../account-core/src/session"
import { retireSyncDevice } from "../memory-core/src/sync/device-retire"
import { parseDevicesFlags, runDevicesVerb } from "./account-devices"
import { type DeviceServiceOutcome, precheckSignInFlags, runSignInVerb } from "./account-sign-in"
import { AUDIT_UNAVAILABLE_NOTE, type CustodyLog, processCustodyLog } from "../account-core/src/calls/custody-log"
import { accountForget } from "../account-core/src/calls/forget"
import { handOverSignIn } from "../account-core/src/hand-over-sign-in"
import { sessionFailure, signedOut } from "./account-session-outcome"
import { ACCOUNT_EXIT, accountStoreFailure, showAccount } from "./account-show"
import { accountStoreDependencies, runAccountStore } from "./account-store"
import { cliDeviceServiceHandoff } from "./device-service-handoff"
import { setUpRemoteAfterSignIn } from "./remote-entry"

export { ACCOUNT_EXIT }

// `omo account` lets the desktop share this machine's one OS-keychain credential with `omo login`
// (one sync device per machine). It is a machine interface: one JSON line on stdout, secrets only on
// stdin and stdout, and the exit code carries the outcome (codes in account-show.ts). `sign-in` alone prints JSON
// lines, one object per line and nothing else on stdout, because its user code must reach the caller before the
// approval it waits for (account-sign-in.ts).

export interface AccountCommandDependencies {
  readonly api: string
  readonly store: CredentialStore
  readonly home?: string
  readonly pinDir: () => string
  /** Retires the memory-sync pin of a principal whose keys this command discards (#12280); absent, none is retired. */
  readonly beforeKeysDiscarded?: BeforeKeysDiscarded
  /** This machine's device service: adopt hands it the adopted keys, every forget and ended session forgets the device. */
  readonly deviceService?: DeviceServiceHandoff
  /** The device-service setup a fresh sign-in runs; absent, `sign-in` reports the device service `not_on`. */
  readonly setUpDeviceService?: () => Promise<DeviceServiceOutcome>
  /** `show`: how the device-service setup a sign-in left to the background stands (omo#15672). */
  readonly deviceServiceSetup?: () => BackgroundSetup | undefined
  readonly readStdin: () => Promise<string>
  readonly output: (line: string) => void
  readonly error: (line: string) => void
  /** The wait between sign-in polls; absent, real time. */
  readonly sleep?: (ms: number) => Promise<void>
}

const deviceOf = (credentials: Credentials) => ({ id: credentials.device.id, name: credentials.device.name })

const reply = (dependencies: AccountCommandDependencies, value: unknown, code: number = ACCOUNT_EXIT.ok): number => {
  dependencies.output(JSON.stringify(value))
  return code
}

const retireHook = (dependencies: AccountCommandDependencies): BeforeKeysDiscarded =>
  dependencies.beforeKeysDiscarded ?? (async () => undefined)

const sessionOf = (dependencies: AccountCommandDependencies, signal?: AbortSignal): Session =>
  createSession({
    api: dependencies.api,
    store: dependencies.store,
    ...(signal === undefined ? {} : { signal }),
    beforeKeysDiscarded: retireHook(dependencies),
    log: dependencies.error,
    ...(dependencies.home === undefined ? {} : { home: dependencies.home }),
    ...(dependencies.deviceService === undefined ? {} : { deviceService: dependencies.deviceService }),
  })

const parseInput = (text: string): Credentials | null => {
  try {
    const parsed = credentialSchema.safeParse(JSON.parse(text))
    if (!parsed.success) return null
    // Local recovery markers are not fresh-adoption input. Keep service owner/proof fields
    // for the protocol-2 adoption adapter; they do not activate protocol 2 on their own.
    const { refreshState: _state, refreshAttempt: _attempt, ...credentials } = parsed.data
    return credentials
  } catch {
    return null
  }
}

async function adopt(dependencies: AccountCommandDependencies, replace: boolean): Promise<number> {
  const incoming = parseInput(await dependencies.readStdin())
  if (incoming === null) {
    dependencies.error("omo account adopt: stdin is not a valid credential")
    return ACCOUNT_EXIT.invalid
  }
  const session = sessionOf(dependencies)
  let adopted: Credentials | undefined
  let storage: ReturnType<NonNullable<CredentialStore["storage"]>> | undefined
  const refused = await session.update(
    async (current) => {
      if (current !== null && current.device.id !== incoming.device.id && !replace) {
        return reply(dependencies, { conflict: { device: deviceOf(current) } }, ACCOUNT_EXIT.conflict)
      }
      const keepCurrent =
        current !== null &&
        current.device.id === incoming.device.id &&
        current.refreshState !== "uncertain" &&
        Date.parse(current.accessTokenExpiresAt) > Date.parse(incoming.accessTokenExpiresAt)
      if (current !== null && current.device.id !== incoming.device.id) await session.discard(current, "replaced")
      if (!keepCurrent) await dependencies.store.write(incoming)
      await session.clearSignedOutMarker()
      adopted = keepCurrent ? current : incoming
      storage = dependencies.store.storage?.()
      return undefined
    },
    { replaceInvalid: replace },
  )
  if (refused !== undefined || adopted === undefined) return refused ?? ACCOUNT_EXIT.failed
  // The marker is gone, so the keys go to the device service. The reply waits for it: a renewal can end the sign-in.
  if (dependencies.deviceService !== undefined)
    try {
      if ((await handOverSignIn(dependencies.deviceService, session, adopted)) === "signed_out")
        return signedOut(dependencies, session)
    } catch (error) {
      return sessionFailure(dependencies, session, error, "omo account adopt: the hand-over failed")
    }
  return reply(dependencies, {
    adopted: true,
    device: deviceOf(incoming),
    ...(storage === undefined ? {} : { storage }),
  })
}

async function token(dependencies: AccountCommandDependencies): Promise<number> {
  const session = sessionOf(dependencies)
  try {
    const current = await session.accessSnapshot()
    if (current === null) return signedOut(dependencies, session)
    return reply(dependencies, {
      accessToken: current.accessToken,
      accessTokenExpiresAt: current.accessTokenExpiresAt,
      device: deviceOf(current),
      ...(current.owner === undefined ? {} : { owner: current.owner }),
    })
  } catch (error) {
    return sessionFailure(dependencies, session, error, "omo account token: the refresh failed")
  }
}

async function runVerb(dependencies: AccountCommandDependencies, args: readonly string[]): Promise<number> {
  // Help is answered before touching the credential store, stdin, or network (#17043).
  const { accountHelp } = await import("./account-usage")
  const help = accountHelp(args)
  if (help !== undefined) {
    dependencies.output(help)
    return ACCOUNT_EXIT.ok
  }
  const [verb, ...flags] = args
  switch (verb) {
    case "show":
      return showAccount(dependencies, flags)
    case "adopt": {
      if (flags.length > 1 || (flags.length === 1 && flags[0] !== "--replace")) {
        dependencies.error("omo account adopt: use adopt or adopt --replace")
        return ACCOUNT_EXIT.invalid
      }
      return adopt(dependencies, flags.length === 1)
    }
    case "token": {
      if (flags.length > 0) {
        dependencies.error("omo account token: takes no flags")
        return ACCOUNT_EXIT.invalid
      }
      return token(dependencies)
    }
    case "export": {
      if (flags.length > 0) {
        dependencies.error("omo account export: takes no flags")
        return ACCOUNT_EXIT.invalid
      }
      const current = await dependencies.store.read()
      return current === null ? signedOut(dependencies, sessionOf(dependencies)) : reply(dependencies, current)
    }
    case "forget": {
      if (flags.length > 0) {
        const device = flags[1]
        if (
          flags.length !== 2 ||
          flags[0] !== "--device" ||
          device === undefined ||
          device === "" ||
          device.startsWith("--")
        ) {
          dependencies.error("omo account forget: use forget or forget --device <id>")
          return ACCOUNT_EXIT.invalid
        }
      }
      const forgotten = await accountForget(
        {
          session: sessionOf(dependencies),
          store: dependencies.store,
          ...(dependencies.deviceService === undefined ? {} : { deviceService: dependencies.deviceService }),
          custody: processCustodyLog(),
        },
        flags.length === 0 ? {} : { device: flags[1] },
      )
      if (forgotten.kind === "ok") {
        if (forgotten.value.auditUnavailable === true) dependencies.error(AUDIT_UNAVAILABLE_NOTE)
        return reply(dependencies, { forgotten: true })
      }
      if (forgotten.code === "unreadable_credential") {
        dependencies.error(forgotten.message)
        return reply(dependencies, { forgotten: false, error: "unreadable-credential" }, ACCOUNT_EXIT.failed)
      }
      if (forgotten.code === "empty_device") return ACCOUNT_EXIT.invalid
      dependencies.error(
        `omo account forget --device acts on this device only; sign out device ${flags[1]} with omo account devices revoke ${flags[1]}`,
      )
      return reply(dependencies, { forgotten: false, device: forgotten.device }, ACCOUNT_EXIT.conflict)
    }
    case "store":
      return runAccountStore(
        accountStoreDependencies(dependencies.api, { output: dependencies.output, error: dependencies.error }),
        flags,
      )
    case "devices": {
      const parsed = parseDevicesFlags(dependencies, flags)
      if (!parsed.ok) return ACCOUNT_EXIT.invalid
      return runDevicesVerb(dependencies, sessionOf(dependencies), flags)
    }
    case "sign-in": {
      const early = precheckSignInFlags(dependencies, flags)
      if (early !== undefined) return early
      return runSignInVerb(
        {
          ...dependencies,
          session: sessionOf(dependencies),
          setUpDeviceService: dependencies.setUpDeviceService ?? (async () => "not_on"),
          custody: processCustodyLog(),
        },
        flags,
      )
    }
    case "retire-sync": {
      // The desktop's discard of its own sealed session (#12280): the pin of that account is retired.
      const account = flags[0] === "--account" && flags.length === 2 ? flags[1] : undefined
      if (account === undefined || account === "" || account.startsWith("--")) {
        dependencies.error("omo account retire-sync: use retire-sync --account <id>")
        return ACCOUNT_EXIT.invalid
      }
      await retireSyncDevice({ pinDir: dependencies.pinDir(), account })
      return reply(dependencies, { retired: true })
    }
    default:
      dependencies.error(
        "usage: omo account show [--account <id>]|adopt [--replace]|token|export|forget [--device <id>]|devices [revoke <id>]|sign-in [--stdin|--check]|retire-sync --account <id>|store status|enable|disable [--discard]",
      )
      return ACCOUNT_EXIT.invalid
  }
}

export async function runAccountVerb(
  dependencies: AccountCommandDependencies,
  args: readonly string[],
): Promise<number> {
  try {
    return await runVerb(dependencies, args)
  } catch (error) {
    return accountStoreFailure(dependencies, error)
  }
}

export async function runAccountCommand(
  args: readonly string[],
  options: { readonly helperCandidates?: readonly string[] } = {},
): Promise<void> {
  registerHelperCandidates(options.helperCandidates ?? [])
  const api = serviceOrigin(process.env.OMO_SERVICE_API_URL ?? "https://api.omo.dev")
  const stderr = (line: string): void => {
    process.stderr.write(`${line}\n`)
  }
  process.exitCode = await runAccountVerb(
    launcherAccountDependencies(api, {
      log: stderr,
      readStdin: () => new Response(Bun.stdin.stream()).text(),
      output: (line) => process.stdout.write(`${line}\n`),
      error: stderr,
    }),
    args.slice(1),
  )
}

type Io = Pick<AccountCommandDependencies, "readStdin" | "output" | "error"> & { readonly log: (line: string) => void }

/** This machine's account as the launcher reaches it: its credential store, sync pin, device service and setup. */
function launcherAccountDependencies(api: string, io: Io) {
  const pinDir = () => syncPinDir(resolveMemoryRoot(process.env, process.cwd()))
  // One store per command: its keyring check and fallback notice are per store (#10658 review).
  let store: CredentialStore | undefined
  return {
    api,
    get store() {
      store ??= createCredentialStore(api, { wait: INTERACTIVE_READ_WAIT })
      return store
    },
    pinDir,
    beforeKeysDiscarded: retireSyncPinOnDiscard({ pinDir, log: io.log }),
    deviceService: cliDeviceServiceHandoff({ api, log: io.log }),
    setUpDeviceService: () => setUpRemoteAfterSignIn(io.log),
    deviceServiceSetup: () => readBackgroundSetup(deviceServiceStateDir()),
    ...io,
  }
}

const silent = (): void => undefined

/**
 * account.signIn for the omo-ai/sdk entry (security design 5.4): the launcher's own sign-in, run in the caller's process
 * with exactly the dependencies `omo account sign-in` uses. Nothing is printed: the caller hears the codes through
 * onUserCode and the outcome through the answer.
 */
export function signInInLauncher(api: string, request: SignInRequest, custody?: CustodyLog) {
  const deps = launcherAccountDependencies(api, {
    log: silent,
    output: silent,
    error: silent,
    readStdin: async () => "",
  })
  const { store, deviceService, setUpDeviceService } = deps
  const session = sessionOf(deps, request.signal)
  return accountSignIn(
    {
      api,
      session,
      store,
      deviceService,
      accountsOpen: serviceAccountsOpen(),
      setUpDeviceService,
      ...(custody === undefined ? {} : { custody }),
    },
    request,
  )
}
