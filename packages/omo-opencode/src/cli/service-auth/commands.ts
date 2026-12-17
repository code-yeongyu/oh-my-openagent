import { Command } from "commander"
import { accountSignIn, DEFAULT_ACCOUNTS_ORIGIN } from "@oh-my-opencode/account-core/calls/sign-in"
import { AUDIT_UNAVAILABLE_NOTE, processCustodyLog } from "@oh-my-opencode/account-core/calls/custody-log"
import { accountSignOut } from "@oh-my-opencode/account-core/calls/sign-out"
import { accountWhoami, notSignedInMessage } from "@oh-my-opencode/account-core/calls/whoami"
import { isCancel, select, confirm } from "@clack/prompts"
import { serviceAccountsOpen } from "@oh-my-opencode/account-core/accounts-gate"
import { isClosedBareLogin, isClosedDeviceLogin, withClosedDeviceLoginOptions } from "./closed-device-login"
import {
  createCredentialStore,
  CredentialStoreError,
  INTERACTIVE_READ_WAIT,
} from "@oh-my-opencode/account-core/keystore"
import { beginLogin } from "@oh-my-opencode/account-core/login-prelude"
import { type ChooseDevice, type ListedDevice, serviceOrigin, SignInError } from "@oh-my-opencode/account-core/protocol"
import { decideReplace } from "@oh-my-opencode/account-core/replace-device"
import { resolveMemoryRoot, syncPinDir } from "@oh-my-opencode/memory-core/sync-device-retire"

import { createSession, type DeviceServiceHandoff } from "@oh-my-opencode/account-core/session"
import { retireSyncPinOnDiscard } from "@oh-my-opencode/account-core/sync-pin-retire"
import { terminalText } from "@oh-my-opencode/account-core/terminal-text"
import { dedicatedStoreState } from "@oh-my-opencode/account-core/keychain-helper/dedicated-store"

// #13116 design 7: a sign-in kept in OmO's own keychain says so; the login keychain default adds no line.
function noteDedicatedStore(): void {
  if (process.platform === "darwin" && dedicatedStoreState() === "active")
    console.log("The sign-in is kept in OmO's own keychain on this Mac (omo account store status).")
}

type Options = {
  readonly api?: string
  readonly accounts?: string
  readonly device?: boolean
  readonly browser?: boolean
  readonly replace?: boolean
  readonly help?: boolean
}

/** What the host adds to the account commands: its device service for an API origin (design D r9 sections 4-5). */
export type ServiceAuthHooks = { readonly deviceService?: (api: string) => DeviceServiceHandoff }

export { beginLogin }

export function deviceChoices(devices: readonly ListedDevice[]) {
  return devices.map((device) => ({ value: device.id, label: terminalText(device.name) }))
}

const chooseDevice: ChooseDevice = async (devices) => {
  if (!process.stdin.isTTY || devices.length === 0) {
    console.error("Device limit reached. Run omo login in an interactive terminal to choose a device to remove.")
    return null
  }
  const chosen = await select({
    message: "Device limit reached. Remove a device to sign in?",
    options: [{ value: "", label: "Cancel (keep all devices)" }, ...deviceChoices(devices)],
  })
  if (isCancel(chosen) || chosen === "") return null
  const agreed = await confirm({ message: "Sign out the selected device?", initialValue: false })
  return agreed === true ? chosen : null
}

export { DEFAULT_ACCOUNTS_ORIGIN }

/** The default OmO API origin; a different one is printed before any device code (#13265). */
const DEFAULT_API_ORIGIN = "https://api.omo.dev"

/** The sign-in origin: the `--accounts` flag, then `OMO_SERVICE_ACCOUNTS_URL`, then the default. */
export function accountsOrigin(options: Pick<Options, "accounts">, env: Record<string, string | undefined>): string {
  return serviceOrigin(options.accounts ?? env.OMO_SERVICE_ACCOUNTS_URL ?? DEFAULT_ACCOUNTS_ORIGIN)
}

type ServiceAuthAction = "login" | "logout" | "whoami"

/**
 * #11065: a logout whose credential-store read failed is store-unavailable (exit 9, like omo account's native storage
 * failures): the store was waited on exactly once, nothing was cleared, and the stored credentials were left as they
 * were. Other actions and other errors exit 1. The SDK's exit projection for these verbs is checked against this.
 */
export const serviceAuthExit = (action: ServiceAuthAction, error: unknown): 1 | 9 =>
  action === "logout" && error instanceof CredentialStoreError ? 9 : 1

async function run(action: ServiceAuthAction, options: Options, hooks: ServiceAuthHooks = {}): Promise<void> {
  const controller = new AbortController()
  const cancel = () => controller.abort()
  process.once("SIGINT", cancel)
  process.once("SIGTERM", cancel)
  try {
    const api = serviceOrigin(options.api ?? process.env.OMO_SERVICE_API_URL ?? DEFAULT_API_ORIGIN)
    const store = createCredentialStore(api, { wait: INTERACTIVE_READ_WAIT })
    const deviceService = hooks.deviceService?.(api)
    const session = createSession({
      api,
      store,
      signal: controller.signal,
      ...(deviceService === undefined ? {} : { deviceService }),
      log: (line) => console.error(line),
      beforeKeysDiscarded: retireSyncPinOnDiscard({
        pinDir: () => syncPinDir(resolveMemoryRoot(process.env, process.cwd())),
        log: (line) => console.error(line),
      }),
    })
    if (action === "logout") {
      const { revoked, auditUnavailable } = await accountSignOut({ session, custody: processCustodyLog() })
      console.log("Signed out of OmO. Stored credentials and device keys were removed.")
      if (auditUnavailable === true) console.error(AUDIT_UNAVAILABLE_NOTE)
      if (!revoked)
        console.error(
          "Server device revocation could not be confirmed. Remove this device from the Devices page of your OmO account when connected. A later omo login on this computer also tries to revoke it, but cannot while the service still counts it as this computer's device.",
        )
      return
    }
    if (action === "whoami") {
      const read = await accountWhoami({ store, session })
      if (read.kind === "refused") throw new SignInError(notSignedInMessage())
      const { device, account } = read.value
      const email = account.kind === "read" ? account.email : undefined
      console.log(
        email === undefined
          ? `Signed in to ${api} as ${terminalText(device.name)}.`
          : `Signed in to ${api} as ${terminalText(email)} (${terminalText(device.name)}).`,
      )
      noteDedicatedStore()
      return
    }
    // Local sign-in and the device service first (the core's prelude), so an already-signed-in computer is told to log
    // out even when accounts are unreachable. #13265: a redirected API origin is visible before any code prints, and the
    // success line names the account (C5): a wrong-account approval is silent no longer, and a failed account read still
    // says how to see it.
    const signedIn = await accountSignIn(
      {
        api,
        session,
        store,
        ...(deviceService === undefined ? {} : { deviceService }),
        accountsOpen: serviceAccountsOpen(),
        custody: processCustodyLog(),
      },
      {
        method: options.device ? "device_code" : "browser",
        openBrowser: options.browser !== false,
        accounts: accountsOrigin(options, process.env),
        signal: controller.signal,
        onStarted: () => {
          if (api !== DEFAULT_API_ORIGIN) console.log(`OmO API: ${api}`)
        },
        onUserCode: (code) => {
          console.log(`Open ${code.verificationUri}`)
          console.log(`User code: ${code.userCode}`)
          console.log(`Matching code: ${code.matchingCode}`)
        },
        chooseDevice,
        replaceDevice: decideReplace({
          replace: options.replace === true,
          interactive: process.stdin.isTTY === true,
          confirm: async (message) => (await confirm({ message, initialValue: false })) === true,
          log: (line) => console.log(line),
        }),
      },
    )
    if (signedIn.kind === "refused")
      throw signedIn.code === "accounts_closed"
        ? new SignInError(CLOSED_LOGIN_MESSAGE)
        : signedIn.code === "cancelled"
          ? new SignInError("Sign-in cancelled.")
          : (signedIn.cause ?? new Error(signedIn.message))
    const { replacedDeviceId, auditUnavailable } = signedIn.value
    if (auditUnavailable === true) console.error(AUDIT_UNAVAILABLE_NOTE)
    if (replacedDeviceId !== undefined)
      console.log(`This computer's earlier OmO device (id ${terminalText(replacedDeviceId)}) was signed out.`)
    // omo#14471: the keys never reached this computer's device service. The hand-off already printed the cause and the
    // step that clears it, so the sign-in does not report success.
    if (deviceService?.notHanded?.() !== undefined) {
      process.exitCode = 1
      return
    }
    const email = await session.accountEmail().catch(() => undefined)
    console.log(
      email === undefined
        ? "Signed in to OmO. The account could not be read; run omo whoami to see it."
        : `Signed in to OmO as ${terminalText(email)}.`,
    )
    noteDedicatedStore()
  } catch (error) {
    // The store-unavailable logout is decided before SignInError: CredentialStoreError extends SignInError, and its
    // message would hide the #11065 guidance that nothing was cleared.
    const exit = serviceAuthExit(action, error)
    console.error(
      exit === 9
        ? "OmO could not read the credential store. Stored credentials and device keys were left untouched; run omo logout again when the keyring answers."
        : error instanceof SignInError
          ? error.message
          : controller.signal.aborted
            ? "Sign-in cancelled."
            : "OmO sign-in stopped on an unexpected error. Run the command again, and report it with /bug if it keeps failing.",
    )
    process.exitCode = exit
  } finally {
    process.removeListener("SIGINT", cancel)
    process.removeListener("SIGTERM", cancel)
  }
}

export { SERVICE_ACCOUNTS_OPEN } from "@oh-my-opencode/account-core/accounts-gate"

/** #13265: the forms of omo login that still refuse while accounts are closed hear a refusal that names the route. */
export const CLOSED_LOGIN_MESSAGE =
  "This form of omo login isn't available while OmO accounts are closed. Run plain omo login to sign in by device code (the route for a computer without the OmO desktop app's sign-in), or omo login --device."

const CLOSED_LOGIN_HELP = `Sign in to OmO from this terminal with a device code.

While OmO accounts are closed, omo login signs a computer in by device code: omo prints a
verification URL with a user code and a matching code, a person approves on another device,
and the credential is stored in the OS credential store.

  omo login                 device-code sign-in (a computer without the OmO desktop app's sign-in)
  omo login --device        force the device-code route
  omo login --no-browser    the same, never opening a browser
  omo login --replace       replace this computer's earlier device without asking
  omo login --api <url>     OmO API origin (or OMO_SERVICE_API_URL)

The service's approval page decides who may sign in. A computer whose OmO desktop app or
stored sign-in already has its device is refused instead of registering a second one.
When the service says this computer already has a device, omo login offers to replace it
(an interactive terminal asks, default No; a script passes --replace). The replacement is
approved on the service's page, which then signs the earlier device out.`

const CLOSED_LOGOUT_HELP = `Sign out of OmO: revoke this machine's device and remove the stored credentials and device keys.

  omo logout [--api <url>]

This runs while OmO accounts are closed. One machine is one device: on a computer that
shares the OmO desktop app's sign-in, this signs the whole machine out.`

const CLOSED_WHOAMI_HELP = `Show the current OmO device sign-in.

  omo whoami [--api <url>]

This runs while OmO accounts are closed.`

const CLOSED_AUTH_HELP = { login: CLOSED_LOGIN_HELP, logout: CLOSED_LOGOUT_HELP, whoami: CLOSED_WHOAMI_HELP } as const

function refuseClosedServiceAuth(): never {
  console.error(CLOSED_LOGIN_MESSAGE)
  process.exit(1)
}

function describeClosedAuthCommand(name: "login" | "logout" | "whoami") {
  return () => {
    console.log(CLOSED_AUTH_HELP[name])
    process.exit(0)
  }
}

function configureClosedServiceAuthCommands(program: Command, hooks: ServiceAuthHooks): void {
  configureClosedDeviceLogin(program, hooks)
  for (const name of ["logout", "whoami"] as const) {
    const command = program
      .command(name, { hidden: true })
      .helpOption(false)
      .allowUnknownOption()
      .allowExcessArguments()
      .option("--api <url>")
      .option("--help")
      .action((options: Options) => {
        // #13461: `--help` describes the command, as `login --help` does; any other argument still refuses.
        if (options.help === true) {
          console.log(CLOSED_AUTH_HELP[name])
          return
        }
        if (command.args.length !== 0) refuseClosedServiceAuth()
        return run(name, options, hooks)
      })
    // `omo help <name>` calls the subcommand's help() directly, bypassing its action.
    command.help = describeClosedAuthCommand(name)
  }
}

// While accounts are closed, the one terminal sign-in is the device code, for a computer with no browser or desktop app
// (#12639). The approval page keeps the service's own access policy, so this admits nobody the service does not admit.
// #13265: plain `login` joins the device forms behind the attach refusal (#13096), so a computer with no desktop sign-in
// signs in from the terminal; `login --help` describes the route. Every other closed argv still refuses, naming it.
function configureClosedDeviceLogin(program: Command, hooks: ServiceAuthHooks): void {
  const command = withClosedDeviceLoginOptions(program.command("login", { hidden: true })).action(
    (options: Options) => {
      if (options.help === true) {
        console.log(CLOSED_LOGIN_HELP)
        return
      }
      if (isClosedDeviceLogin(options, command.args) || isClosedBareLogin(options, command.args))
        return run("login", { ...options, device: true }, hooks)
      refuseClosedServiceAuth()
    },
  )
  command.help = describeClosedAuthCommand("login")
}

export function configureServiceAuthCommands(
  program: Command,
  open = serviceAccountsOpen(),
  hooks: ServiceAuthHooks = {},
): void {
  if (!open) {
    configureClosedServiceAuthCommands(program, hooks)
    return
  }
  program
    .command("login")
    .description("Sign in to OmO using the OS credential store")
    .option("--device", "Use a device code instead of a browser callback")
    .option("--no-browser", "Sign in by device code without opening a browser")
    .option("--replace", "Replace this computer's earlier device without asking, when the service reports one")
    .option("--api <url>", "OmO API origin (or OMO_SERVICE_API_URL)")
    .option("--accounts <url>", "OmO sign-in page origin (or OMO_SERVICE_ACCOUNTS_URL)")
    .action((options: Options) => run("login", options, hooks))
  for (const action of ["logout", "whoami"] as const) {
    program
      .command(action)
      .description(
        action === "logout" ? "Remove stored OmO credentials and device keys" : "Show the current OmO device sign-in",
      )
      .option("--api <url>", "OmO API origin (or OMO_SERVICE_API_URL)")
      .action((options: Options) => run(action, options, hooks))
  }
}

/** The root program the service-auth bundle parses `omo login|logout|whoami` with. */
export function serviceAuthProgram(open = serviceAccountsOpen(), hooks: ServiceAuthHooks = {}): Command {
  const program = new Command("omo")
  configureServiceAuthCommands(program, open, hooks)
  return program
}

export async function runServiceAuthCommand(args: readonly string[], hooks: ServiceAuthHooks = {}): Promise<void> {
  await serviceAuthProgram(serviceAccountsOpen(), hooks).parseAsync([...args], { from: "user" })
}
