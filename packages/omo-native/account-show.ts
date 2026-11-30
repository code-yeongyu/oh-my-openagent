import { userHomeDir } from "../utils/src/home-directory"
import type { AccountShowResult } from "../device-service-core/src/account-state.ts"
import type { BackgroundSetup } from "../device-service-core/src/background-setup.ts"
import { resolveMemoryRoot } from "../memory-core/src/identity/layout"
import { loadTrustAnchor } from "../memory-core/src/sync/crypto/trust-pin.ts"
import { syncPinDir } from "../memory-core/src/sync/pin-dir"
import {
  type CredentialStore,
  CredentialStoreError,
  createCredentialStore,
  credentialId,
  KeychainLockedError,
  SESSION_READ_WAIT,
  SecretServiceUnavailableError,
} from "../omo-opencode/src/cli/service-auth/keystore"
import { type Credentials, SignInError, serviceOrigin } from "../omo-opencode/src/cli/service-auth/protocol"
import { readRecoveryClock, type RecoveryClock } from "../omo-opencode/src/cli/service-auth/recovery-clock"
import { eligibleAttempt } from "../omo-opencode/src/cli/service-auth/refresh-attempt"
import { readSignedOutMarker, signedOutMarkerPath } from "../omo-opencode/src/cli/service-auth/signed-out-marker"

// `omo account show`, apart from the verbs that sign in, refresh or hand keys over: it reads the stored credential, the
// signed-out marker and the sync pin, and nothing here reaches the account service (omo#13440).
// Exit 9 reports native storage failures/timeouts as {"error":"store-unavailable"} without another read.
// Exit 10 is exit 4 after an explicit `omo logout` (its marker, #11434): 4 alone may be a store that read empty.
export const ACCOUNT_EXIT = {
  ok: 0,
  failed: 1,
  invalid: 2,
  conflict: 3,
  signedOut: 4,
  ended: 5,
  uncertain: 6,
  keychainLocked: 7,
  keychainUnavailable: 8,
  storeUnavailable: 9,
  loggedOut: 10,
} as const

export interface AccountShowDependencies {
  readonly api: string
  readonly store: CredentialStore
  readonly home?: string
  readonly pinDir: () => string
  /** The device-service setup `omo login` left to the background (omo#15672); absent, none is reported. */
  readonly deviceServiceSetup?: () => BackgroundSetup | undefined
  /** Defaults to the OS recovery clock. An uncertain fence is expired when this clock cannot prove the attempt. */
  readonly recoveryClock?: RecoveryClock
  readonly output: (line: string) => void
  readonly error: (line: string) => void
}

const deviceOf = (credentials: Credentials) => ({ id: credentials.device.id, name: credentials.device.name })

const isAttemptRecord = (value: unknown): value is { readonly state?: unknown } =>
  typeof value === "object" && value !== null && !Array.isArray(value)

// `uncertain` is in progress only while a protocol-2 attempt is still eligible on this boot. No attempt, an
// exhausted attempt, or one the recovery clock rejects (deadline, reboot, clock loss) is terminal: `omo token`
// already ends that session, and the desktop must not treat it as a renewal still running.
async function reportedRefreshState(current: Credentials, origin: string, clock: RecoveryClock): Promise<string> {
  if (current.refreshState !== "uncertain") return current.refreshState ?? "ok"
  const attempt = current.refreshAttempt
  if (attempt === undefined || attempt === null) return "expired"
  if (isAttemptRecord(attempt) && attempt.state === "exhausted") return "expired"
  if (current.owner === undefined) return "expired"
  const eligible = eligibleAttempt(attempt, serviceOrigin(origin), current.owner, current.refreshToken, await clock())
  return eligible === null ? "expired" : "uncertain"
}

const reply = (dependencies: AccountShowDependencies, value: unknown, code: number = ACCOUNT_EXIT.ok): number => {
  dependencies.output(JSON.stringify(value))
  return code
}

// A trust pin is written only after the device verified its membership, so a pin means this device
// joined memory sync for that account.
async function syncStateOf(pinDir: string, account: string): Promise<"joined" | "not_joined" | "corrupt_pin"> {
  const pin = await loadTrustAnchor(pinDir, account)
  if (pin.ok) return "joined"
  return pin.reason === "corrupt_pin" ? "corrupt_pin" : "not_joined"
}

const accountSignedOutMarker = (dependencies: Pick<AccountShowDependencies, "api" | "home">) =>
  readSignedOutMarker(signedOutMarkerPath(dependencies.home ?? userHomeDir(), credentialId(dependencies.api)))

export async function showAccount(dependencies: AccountShowDependencies, flags: readonly string[]): Promise<number> {
  const current = await dependencies.store.read()
  const accountAt = flags.indexOf("--account")
  const account = accountAt === -1 ? undefined : flags[accountAt + 1]
  if (accountAt !== -1 && (account === undefined || account === "")) {
    dependencies.error("omo account show: --account needs an account id")
    return ACCOUNT_EXIT.invalid
  }
  const sync = account === undefined ? {} : { sync: await syncStateOf(dependencies.pinDir(), account) }
  const marker = current === null ? await accountSignedOutMarker(dependencies) : null
  // Where the shared sign-in lives, or would be kept (#7185b): the OS store, or Linux's private state file.
  const storage = dependencies.store.storage === undefined ? {} : { storage: dependencies.store.storage() }
  const setup = current === null ? undefined : dependencies.deviceServiceSetup?.()
  return reply(
    dependencies,
    current === null
      ? { signedIn: false, ...(marker === null ? {} : { signedOut: marker }), ...sync, ...storage }
      : {
          signedIn: true,
          device: deviceOf(current),
          refreshState: await reportedRefreshState(
            current,
            dependencies.api,
            dependencies.recoveryClock ?? readRecoveryClock,
          ),
          ...sync,
          ...storage,
          ...(setup === undefined ? {} : { deviceServiceSetup: setup }),
        },
  )
}

export function accountStoreFailure(dependencies: AccountShowDependencies, error: unknown): number {
  if (error instanceof KeychainLockedError) {
    dependencies.error(error.message)
    return reply(dependencies, { keychain: "locked" }, ACCOUNT_EXIT.keychainLocked)
  }
  if (error instanceof SecretServiceUnavailableError) {
    dependencies.error(error.message)
    return reply(dependencies, { keychain: "unavailable" }, ACCOUNT_EXIT.keychainUnavailable)
  }
  if (error instanceof CredentialStoreError) {
    dependencies.error(error.message)
    return reply(dependencies, { error: "store-unavailable" }, ACCOUNT_EXIT.storeUnavailable)
  }
  dependencies.error(
    error instanceof SignInError || error instanceof Error ? error.message : "omo account: the operation failed",
  )
  return ACCOUNT_EXIT.failed
}

/** `omo account show` with the account verbs' error mapping, without the modules that reach the account service. */
async function runAccountShow(dependencies: AccountShowDependencies, flags: readonly string[]): Promise<number> {
  try {
    return await showAccount(dependencies, flags)
  } catch (error) {
    return accountStoreFailure(dependencies, error)
  }
}

/** The account service origin this process signs in against: OMO_SERVICE_API_URL, else the production API. */
export const accountServiceApi = (): string => serviceOrigin(process.env.OMO_SERVICE_API_URL ?? "https://api.omo.dev")

/**
 * `omo account show` run in this process with no arguments, for the remote verbs' first step: exit code and stdout.
 * The store's own lines (the recovery hint for an invalid stored sign-in, a locked keychain) go to `error`, never into
 * the stdout the caller parses (#13638). `openStore` replaces the OS credential store in tests.
 */
export async function readAccountInProcess(
  error: (line: string) => void,
  openStore: (api: string) => CredentialStore = (api) => createCredentialStore(api, { wait: SESSION_READ_WAIT }),
): Promise<AccountShowResult> {
  const api = accountServiceApi()
  const lines: string[] = []
  let store: CredentialStore | undefined
  const exitCode = await runAccountShow(
    {
      api,
      get store() {
        store ??= openStore(api)
        return store
      },
      pinDir: () => syncPinDir(resolveMemoryRoot(process.env, process.cwd())),
      output: (line) => lines.push(line),
      error,
    },
    [],
  )
  return { exitCode, stdout: lines.join("\n") }
}
