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
import type { Credentials } from "../account-core/src/protocol"
import type { DeviceServiceHandoff } from "../account-core/src/session"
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

/** The account a sign-in belongs to, asked of the service with the token the sign-in holds in memory. */
async function accountOf(api: string, credentials: Credentials, doFetch: typeof fetch): Promise<string> {
  if (credentials.accountId !== undefined) return credentials.accountId
  refuseIfLocalOnly("omo-native/device-service-handoff.ts accountOf")
  const response = await doFetch(`${api}/v1/me`, { headers: syncRequestHeaders(credentials.accessToken) })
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
    adopt: async (credentials) => {
      notHanded = undefined
      // No running service: nothing to hand over, so not even the account is asked for.
      if (!existsSync(deviceServiceEndpointPath(stateDir))) return
      try {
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
        notHanded = notHandedLine(error instanceof Error ? error.message : String(error))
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
