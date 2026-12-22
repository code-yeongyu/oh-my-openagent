import { existsSync } from "node:fs"
import {
  connectDeviceService,
  type DeviceService,
  deviceServiceEndpointPath,
  deviceServiceStateDir,
  forgetDeviceService,
  handDeviceKeys,
} from "../device-service-core/src/index.ts"
import { type ConnectFailure, connectOrNotRunning } from "../device-service-core/src/hand-device-keys.ts"
import { refuseIfLocalOnly } from "../device-service-core/src/local-only.ts"
import { syncRequestHeaders } from "../memory-core/src/sync/contract-version"
import { resolveMemoryRoot } from "../memory-core/src/identity/layout"
import { syncPinDir } from "../memory-core/src/sync/pin-dir"
import { escapeForDisplay } from "@oh-my-opencode/utils/escape-for-display"
import { handOverSignIn } from "../account-core/src/hand-over-sign-in"
import { createCredentialStore, CredentialStoreError, SESSION_READ_WAIT } from "../account-core/src/keystore"
import { RecoveryPending } from "../account-core/src/owned-refresh"
import type { Credentials } from "../account-core/src/protocol"
import { createSession, type DeviceServiceHandoff, type Session, SessionEnded } from "../account-core/src/session"
import { retireSyncPinOnDiscard } from "../account-core/src/sync-pin-retire"
import packageJson from "./package.json" with { type: "json" }

// omo#14471: a sign-in whose keys did not reach a service that left its endpoint file says so, with the cause and the
// step that clears it. The keys reach a restarted service from the next omo session (the memory device session).
const NOT_HANDED: Readonly<Record<ConnectFailure, string>> = {
  dead_endpoint: "the device service is not running",
  refused: "the device service refused this client",
  unreadable: "the device service's state files are missing or not readable as you",
  timed_out: "the device service did not answer in time",
  failed: "the device service could not be reached",
}
const notHandedLine = (reason: string): string =>
  `OmO device service: this sign-in did not reach it, so remote sessions stay signed out on this device: ${reason}. Run \`omo remote enable\`, then start omo once to hand the sign-in over.`

const isRecord = (value: unknown): value is Record<string, unknown> => typeof value === "object" && value !== null

// `omo account adopt` answers after the hand-off, so a stalled account read must not hold its reply back for long.
const ACCOUNT_READ_LIMIT_MS = 10_000

/** The account a sign-in belongs to, asked of the service with the token the sign-in holds in memory. */
async function accountOf(api: string, credentials: Credentials, doFetch: typeof fetch): Promise<string> {
  if (credentials.accountId !== undefined) return credentials.accountId
  refuseIfLocalOnly("omo-native/device-service-handoff.ts accountOf")
  const response = await doFetch(`${api}/v1/me`, {
    headers: syncRequestHeaders(credentials.accessToken),
    signal: AbortSignal.timeout(ACCOUNT_READ_LIMIT_MS),
  })
  if (response.status === 401) throw new Error("sign-in required: the account service refused this sign-in (401)")
  if (!response.ok) throw new Error(`the account read failed (${response.status})`)
  const body: unknown = await response.json()
  const id = isRecord(body) && isRecord(body["account"]) ? body["account"]["id"] : undefined
  if (typeof id !== "string" || id === "") throw new Error("the account read named no account")
  return id
}

/**
 * The omo CLI's device service hand-off (design D r9 sections 4-5): a fresh sign-in's keys and account go to a running
 * device service from memory; every local end of a sign-in makes it forget the device. It never installs or starts a
 * service and never reads the credential store. A failure is one line on `log` and never throws: relayd also refuses to
 * mint while omo's signed-out marker exists. A hand-off that did not reach an installed service is also kept in
 * `notHanded`, which `omo login` fails on (omo#14471).
 */
export function cliDeviceServiceHandoff(options: {
  readonly api: string
  readonly log: (line: string) => void
  readonly stateDir?: string
  readonly connect?: () => Promise<DeviceService>
  readonly fetch?: typeof fetch
}): DeviceServiceHandoff {
  const stateDir = options.stateDir ?? deviceServiceStateDir()
  const connect = options.connect ?? (() => connectDeviceService({ version: packageJson.version, stateDir }))
  const doFetch = options.fetch ?? fetch
  const report = (what: string) => (error: unknown) => {
    options.log(
      `OmO device service: ${what} did not complete (${error instanceof Error ? error.message : String(error)}).`,
    )
  }
  let notHanded: string | undefined
  return {
    adopt: async (stored, renew) => {
      notHanded = undefined
      // No running service: nothing to hand over, so not even the account is asked for.
      if (!existsSync(deviceServiceEndpointPath(stateDir))) return
      try {
        // Only a sign-in that names no account needs its token, so only that one is renewed.
        const credentials = stored.accountId === undefined && renew !== undefined ? await renew() : stored
        if (credentials === null) throw new Error("this device is no longer signed in")
        const account = await accountOf(options.api, credentials, doFetch)
        const outcome = await handDeviceKeys({
          stateDir,
          connect,
          when: "always",
          credential: {
            device: { id: credentials.device.id, name: credentials.device.name },
            signingPrivateKey: credentials.signingPrivateKey,
            sealingPrivateKey: credentials.sealingPrivateKey,
            account,
          },
        })
        if (typeof outcome === "object")
          notHanded = notHandedLine(`${NOT_HANDED[outcome.notHanded]} (${outcome.notHanded}: ${outcome.detail})`)
      } catch (error) {
        // An ended sign-in needs a new one; the step `notHandedLine` names cannot help it.
        notHanded =
          error instanceof SessionEnded
            ? `OmO device service: this sign-in did not reach it: ${error.message}`
            : notHandedLine(error instanceof Error ? error.message : String(error))
      }
      if (notHanded !== undefined) options.log(notHanded)
    },
    notHanded: () => notHanded,
    machineDevice: async () => {
      // No endpoint file: the service is not installed here. A leftover file that nothing answers is not absence.
      if (!existsSync(deviceServiceEndpointPath(stateDir))) return { kind: "absent" }
      // Kept, not logged: the sign-in refuses with this reason, so a "treated as not running" line would contradict it.
      let failure: string | undefined
      const service = await connectOrNotRunning(connect, (line) => {
        failure = line
      })
      if (service === "not_running") {
        return {
          kind: "unknown",
          reason: failure ?? "the device service endpoint is present but nothing answered",
          endpoint: deviceServiceEndpointPath(stateDir),
        }
      }
      try {
        const status = await service.status()
        return status.device === null ? { kind: "absent" } : { kind: "held", device: status.device }
      } catch (error) {
        return { kind: "unknown", reason: error instanceof Error ? error.message : String(error) }
      } finally {
        service.close()
      }
    },
    forget: async () => {
      try {
        await forgetDeviceService({ stateDir, connect, log: options.log })
      } catch (error) {
        report("forgetting this device")(error)
      }
    },
  }
}

type LinkStore = Omit<NonNullable<Parameters<typeof createCredentialStore>[1]>, "wait">

/**
 * The stored sign-in `omo remote enable` links the device service with. It runs inside enable and the bootstrap, never
 * in front of a person answering a dialog, so it is a session read: it gives up at SESSION_READ_WAIT instead of waiting
 * on an unanswered keychain approval (#11999). `store` carries the OS store seams only; the wait is not the caller's.
 */
export function readLinkCredentials(
  api: string,
  store: LinkStore = {},
): ReturnType<ReturnType<typeof createCredentialStore>["read"]> {
  return createCredentialStore(api, { ...store, wait: SESSION_READ_WAIT }).read()
}

/** Refreshes the sign-in under the same read deadline as `readLinkCredentials`; a refused one retires its sync pin. */
const linkSession = (api: string, store: LinkStore): Session => {
  const log = (line: string): void => void process.stderr.write(`${escapeForDisplay(line, { keepLineFeeds: true })}\n`)
  return createSession({
    api,
    store: createCredentialStore(api, { ...store, wait: SESSION_READ_WAIT }),
    beforeKeysDiscarded: retireSyncPinOnDiscard({
      pinDir: () => syncPinDir(resolveMemoryRoot(process.env, process.cwd())),
      log,
    }),
    log,
  })
}

/** Links the device service with the stored sign-in; "signed_out" when there is none, or when it turned out to have ended. */
export async function linkStoredSignIn(
  api: string,
  deviceService: Pick<DeviceServiceHandoff, "adopt">,
  store: LinkStore = {},
): Promise<"linked" | "signed_out"> {
  const stored = await readLinkCredentials(api, store)
  if (stored === null) return "signed_out"
  try {
    return (await handOverSignIn(deviceService, linkSession(api, store), stored)) === "signed_out"
      ? "signed_out"
      : "linked"
  } catch (error) {
    if (error instanceof SessionEnded) return "signed_out"
    // The hand-off has reported it; like any other failed hand-off, it does not stop remote from being enabled.
    if (error instanceof RecoveryPending || error instanceof CredentialStoreError) return "linked"
    throw error
  }
}
