import { readDeviceServiceDevices, readDeviceServiceStatus } from "@oh-my-opencode/device-service-core"
import { deviceServiceStateDir } from "@oh-my-opencode/device-service-core/state-dir"
import { userHomeDir } from "@oh-my-opencode/utils/home-directory"
import {
  enrollmentGrantPrefix,
  type MintAnswer,
  type MintOptions,
  mintDeviceInvite,
  signWithDeviceKey,
  spendEnrollmentGrant,
} from "@oh-my-opencode/omo-opencode/service-auth"
import { createOmoNativeProductConfig } from "../../telemetry/product-identity"
import type { AccountAccess } from "../access"
import type { SessionPort } from "../access-types"
import { deviceRevoked, liveDevices } from "../account"
import type { OmoResult } from "../result"
import type { EnrollPorts, MachineSightings } from "."
import { StepRefusal } from "./outcome"

const sleep = (ms: number, signal?: AbortSignal): Promise<void> =>
  new Promise((resolve, reject) => {
    if (signal?.aborted === true) return reject(signal.reason)
    const timer = setTimeout(resolve, ms)
    signal?.addEventListener(
      "abort",
      () => {
        clearTimeout(timer)
        reject(signal.reason)
      },
      { once: true },
    )
  })

// The states in which this device's device service will not see the new machine come online however long read_back waits:
// the relay refuses the account, nobody is signed in, the service is off, locked out of its keychain or held for an update.
const STOPPED: ReadonlySet<string> = new Set([
  "plan_required",
  "signed_out",
  "sign_in_required",
  "disabled",
  "not_configured",
  "keychain_locked",
  "update_required",
  "fail_closed",
])

/**
 * This device's device service's answer as read_back sightings. Only a service that is not running is "unavailable"
 * (no wait can succeed), and one whose status is a stopped state names it; one that did not answer in time is unknown,
 * never offline, so it is no sighting yet.
 */
export function sightingsOf(
  status: Awaited<ReturnType<typeof readDeviceServiceStatus>>,
  rows: Awaited<ReturnType<typeof readDeviceServiceDevices>>,
): MachineSightings {
  if (status === "not_running" || rows === "not_running") return "unavailable"
  if (status !== "no_answer" && STOPPED.has(status.state)) return { stopped: status.state }
  if (rows === "no_answer") return []
  return rows.map((row) => ({ id: row.id, state: row.online ? "online" : "offline" }))
}

/** The caller's own sign-in and device service, the OpenSSH client and the real clock. */
export function defaultEnrollPorts(options: {
  readonly access: AccountAccess
  readonly env: Readonly<Record<string, string | undefined>>
  readonly home?: string
}): EnrollPorts {
  const { access } = options
  const signedIn = async <T>(read: Promise<OmoResult<T>>): Promise<T> => {
    const result = await read
    if (result.kind === "ok") return result.value
    throw new StepRefusal("signed_out", "this device cannot read its account", result.error.next_action, {
      code: result.error.code,
    })
  }
  const stateDir = deviceServiceStateDir(process.platform, options.env, options.home ?? userHomeDir())
  // The key goes from the caller's credentials to the signature and nowhere else.
  const minting =
    <B>(mint: (session: SessionPort, body: B, options: MintOptions) => Promise<MintAnswer>) =>
    (body: B) =>
      signedIn(
        access.signedIn(({ session, withSigningKey, refusalOf }) =>
          mint(session, body, { sign: (text) => withSigningKey((key) => signWithDeviceKey(key, text)), refusalOf }),
        ),
      )
  return {
    origin: access.origin,
    liveDeviceIds: async () => (await signedIn(liveDevices(access)())).map((device) => device.id),
    isDeviceRevoked: (id) => signedIn(deviceRevoked(access, id)),
    mintInvite: minting(mintDeviceInvite),
    spendGrant: minting(spendEnrollmentGrant),
    grantNamePrefix: (grant) => signedIn(access.signedIn(({ session }) => enrollmentGrantPrefix(session, grant))),
    machines: async () => {
      const read = { stateDir, version: createOmoNativeProductConfig().packageVersion }
      return sightingsOf(await readDeviceServiceStatus(read), await readDeviceServiceDevices(read))
    },
    clock: { now: Date.now, sleep },
  }
}
