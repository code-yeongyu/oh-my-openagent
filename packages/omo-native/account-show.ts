import type { AccountShowResult } from "../device-service-core/src/account-state.ts"
import type { BackgroundSetup } from "../device-service-core/src/background-setup.ts"
import { resolveMemoryRoot } from "../memory-core/src/identity/layout"
import { loadTrustAnchor } from "../memory-core/src/sync/crypto/trust-pin.ts"
import { syncPinDir } from "../memory-core/src/sync/pin-dir"
import {
  type CredentialStore,
  CredentialStoreError,
  createCredentialStore,
  DedicatedStoreError,
  KeychainDeleteRefusedError,
  KeychainLockedError,
  SESSION_READ_WAIT,
  SecretServiceUnavailableError,
} from "../account-core/src/keystore"
import { accountShow, type SyncState } from "../account-core/src/calls/show"
import { SignInError, serviceOrigin } from "../account-core/src/protocol"
import type { RecoveryClock } from "../account-core/src/recovery-clock"
import type { DeviceServiceHandoff, MachineDeviceState } from "../account-core/src/session"

// `omo account show`, apart from the verbs that sign in, refresh or hand keys over: it reads the stored credential, the
// signed-out marker and the sync pin, and nothing here reaches the account service (omo#13440).
// Exit 9 reports native storage failures/timeouts as {"error":"store-unavailable"} without another read.
// Exit 10 is exit 4 after an explicit `omo logout` (its marker, #11434): 4 alone may be a store that read empty.
// Exit 11 is a delete the unlocked store refused: {"keychain":"delete-refused","osStatus":<code>} (osStatus when the
// store reported one); unlocking or retrying cannot help, removing the item by hand can. An older binary answers 9.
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
  keychainDeleteRefused: 11,
  termsNotAccepted: 12,
} as const

export interface AccountShowDependencies {
  readonly api: string
  readonly store: CredentialStore
  readonly deviceService?: Pick<DeviceServiceHandoff, "machineDevice">
  readonly home?: string
  readonly pinDir: () => string
  /** The device-service setup `omo login` left to the background (omo#15672); absent, none is reported. */
  readonly deviceServiceSetup?: () => BackgroundSetup | undefined
  /** Defaults to the OS recovery clock. An uncertain fence is expired when this clock cannot prove the attempt. */
  readonly recoveryClock?: RecoveryClock
  readonly output: (line: string) => void
  readonly error: (line: string) => void
}

const reply = (dependencies: AccountShowDependencies, value: unknown, code: number = ACCOUNT_EXIT.ok): number => {
  dependencies.output(JSON.stringify(value))
  return code
}

// A trust pin is written only after the device verified its membership, so a pin means this device joined memory sync
// for that account.
async function syncStateOf(pinDir: string, account: string): Promise<SyncState> {
  const pin = await loadTrustAnchor(pinDir, account)
  if (pin.ok) return "joined"
  return pin.reason === "corrupt_pin" ? "corrupt_pin" : "not_joined"
}

export async function showAccount(dependencies: AccountShowDependencies, flags: readonly string[]): Promise<number> {
  let account: string | undefined
  if (flags.length > 0) {
    if (flags[0] === "--account" && flags.length <= 2) {
      const candidate = flags[1]
      if (candidate === undefined || candidate === "" || candidate.startsWith("--")) {
        dependencies.error("omo account show: --account needs an account id")
        return ACCOUNT_EXIT.invalid
      }
      account = candidate
    } else {
      dependencies.error("omo account show: use show or show --account <id>")
      return ACCOUNT_EXIT.invalid
    }
  }
  const shown = await accountShow(
    {
      api: dependencies.api,
      store: dependencies.store,
      ...(dependencies.deviceService?.machineDevice === undefined
        ? {}
        : { machineDevice: dependencies.deviceService.machineDevice }),
      ...(dependencies.home === undefined ? {} : { home: dependencies.home }),
      ...(dependencies.recoveryClock === undefined ? {} : { recoveryClock: dependencies.recoveryClock }),
      syncState: (id) => syncStateOf(dependencies.pinDir(), id),
    },
    account === undefined ? {} : { account },
  )
  if (shown.kind === "refused") {
    dependencies.error("omo account show: --account needs an account id")
    return ACCOUNT_EXIT.invalid
  }
  // A signed-in device also reports how its device service's background setup went (the setup record, when one exists).
  const setup = shown.value.signedIn ? dependencies.deviceServiceSetup?.() : undefined
  return reply(dependencies, setup === undefined ? shown.value : { ...shown.value, deviceServiceSetup: setup })
}

export function accountStoreFailure(dependencies: AccountShowDependencies, error: unknown): number {
  if (error instanceof KeychainLockedError) {
    dependencies.error(error.message)
    return reply(dependencies, { keychain: "locked" }, ACCOUNT_EXIT.keychainLocked)
  }
  if (error instanceof KeychainDeleteRefusedError) {
    dependencies.error(error.message)
    return reply(
      dependencies,
      { keychain: "delete-refused", ...(error.osStatus === undefined ? {} : { osStatus: error.osStatus }) },
      ACCOUNT_EXIT.keychainDeleteRefused,
    )
  }
  if (error instanceof SecretServiceUnavailableError) {
    dependencies.error(error.message)
    return reply(dependencies, { keychain: "unavailable" }, ACCOUNT_EXIT.keychainUnavailable)
  }
  if (error instanceof CredentialStoreError) {
    dependencies.error(error.message)
    // #17315: a refusal from OmO's own keychain names it, so a caller never takes it for the login keychain's decline.
    const store = error instanceof DedicatedStoreError ? { store: "omo" } : {}
    return reply(dependencies, { error: "store-unavailable", ...store }, ACCOUNT_EXIT.storeUnavailable)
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
  machineDevice?: () => Promise<MachineDeviceState>,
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
      ...(machineDevice === undefined ? {} : { deviceService: { machineDevice } }),
    },
    [],
  )
  return { exitCode, stdout: lines.join("\n") }
}
