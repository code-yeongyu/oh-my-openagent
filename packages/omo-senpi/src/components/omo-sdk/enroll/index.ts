import type { MintAnswer, InviteMintBody } from "@oh-my-opencode/omo-opencode/service-auth"
import { deviceServiceHost } from "@oh-my-opencode/device-service-core"
import { signInWithCode } from "./code-sign-in"
import {
  EXIT_KEYCHAIN_LOCKED,
  EXIT_KEYCHAIN_UNAVAILABLE,
  EXIT_STORE_UNAVAILABLE,
  firstJson,
  type SignedInEvent,
  showSchema,
  signInEventSchema,
} from "./events"
import { signInWithInvite } from "./invite-sign-in"
import { type EnrolledDevice, type EnrollOutcome, type EnrollStep, type StepReceipt, StepRefusal } from "./outcome"
import { type EnrollRequest, requestProblem } from "./request"
import { cancelled, targetSession } from "./target-session"

export type { EnrollCode, EnrollOutcome, EnrollStep, StepReceipt } from "./outcome"
export type { EnrollRequest, EnrollWithCode, EnrollWithInvite } from "./request"
export type { SshDestination } from "./ssh-target"
export type { EnrollTarget, TargetExecOptions, TargetExecResult } from "./target"

export type EnrollClock = {
  readonly now: () => number
  readonly sleep: (ms: number, signal?: AbortSignal) => Promise<void>
}

export type MachineSighting = { readonly id: string; readonly state: "online" | "offline" }
/** The caller's device service's view: its sightings, "unavailable" when not running, or a stopped state it reports. */
export type MachineSightings = readonly MachineSighting[] | "unavailable" | { readonly stopped: string }

export type EnrollPorts = {
  /** The account service origin this device signs in to; the target signs in to the same one. */
  readonly origin: string
  /** This account's live device ids, read with the caller's own sign-in. */
  readonly liveDeviceIds: () => Promise<readonly string[]>
  readonly isDeviceRevoked: (id: string) => Promise<boolean>
  /** This device's own device service's view of the account's machines; "unavailable" when that service is not running. */
  readonly machines: () => Promise<MachineSightings>
  /**
   * Mints a device invite for exactly the key the target reported, signed with this device's registered key (#14368).
   * The invite it answers goes to the target's redeem and nowhere else.
   */
  readonly mintInvite: (body: InviteMintBody) => Promise<MintAnswer>
  readonly clock: EnrollClock
}

// The read-back's deadline only: the device service's first install on a new machine can take minutes
// (omo-native/remote-bootstrap.ts), so a shorter wait would report a machine that is about to come online as failed.
export const READ_BACK_DEADLINE_MS = 300_000

// A stopped state of the caller's own device service in enroll's codes: read_back refuses at once instead of waiting out
// its deadline, because that service cannot see the new machine come online until the person acts on it.
function stoppedRefusal(state: string, deviceId: string): StepRefusal {
  const details = { deviceId, state }
  if (state === "plan_required")
    return new StepRefusal(
      "relay_requires_paid_plan",
      "this account's plan has no relay, so this device cannot see the new machine come online",
      "upgrade the account's plan, then check the new device with devices.list",
      details,
    )
  if (state === "signed_out" || state === "sign_in_required")
    return new StepRefusal(
      "signed_out",
      "this device's device service is not signed in",
      "sign this device in to OmO, then enroll again",
      details,
    )
  if (state === "keychain_locked")
    return new StepRefusal(
      "credential_store_locked",
      "this device's device service cannot read its keychain",
      "unlock this device's keychain, then enroll again",
      details,
    )
  return new StepRefusal(
    "device_service_unavailable",
    "this device's device service is not running its connection",
    "check this device's device service (deviceService.status), then enroll again",
    details,
  )
}
const READ_BACK_INTERVAL_MS = 5_000
const INSTALL_TIMEOUT_SECONDS = 900

export async function enrollDevice(request: EnrollRequest, ports: EnrollPorts): Promise<EnrollOutcome> {
  const steps: StepReceipt[] = []
  const api = ports.origin
  let current: EnrollStep = "request"
  const signal = request.signal
  const pass = (step: EnrollStep, note?: string, outcome: StepReceipt["outcome"] = "ok") =>
    steps.push({ step, outcome, ...(note === undefined ? {} : { note }) })
  const begin = (step: EnrollStep) => {
    current = step
    if (signal?.aborted === true) throw cancelled()
  }
  const session = targetSession({ target: request.target, ports, signal, begin })
  const { run } = session
  const route = request.via === "invite" ? "invite" : "code"

  try {
    const problem = requestProblem(request)
    if (problem !== undefined)
      throw new StepRefusal(
        "invalid_arguments",
        "the enroll request is not valid",
        "fix the request, then enroll again",
        {
          problem,
        },
      )
    pass("request")

    begin("reach")
    const preflight = await run({ kind: "preflight" })
    pass("reach")

    begin("preflight")
    const [os = "", arch = "", omo = "", linger = ""] = preflight.lines
    const platform = os === "Linux" ? "linux" : os === "Darwin" ? "darwin" : undefined
    const cpu =
      arch === "x86_64" || arch === "amd64" ? "x64" : arch === "aarch64" || arch === "arm64" ? "arm64" : undefined
    if (platform === undefined || cpu === undefined || deviceServiceHost(platform, cpu) === undefined)
      throw new StepRefusal(
        "unsupported_platform",
        "the device service does not run on the target's platform",
        "enroll a supported machine",
        {
          os: platform ?? "other",
          arch: cpu ?? "other",
        },
      )
    // A user without linger loses its user services when the SSH session ends (systemd), so the read-back may not see it.
    const sessionBound = platform === "linux" && linger === "Linger=no"
    pass("preflight", `${platform}-${cpu}`)

    begin("install")
    // The verb's probe: absent, or present without the route this enrollment takes (an omo older than the invite).
    const verb = async (): Promise<"ready" | "outdated" | "absent"> => {
      const check = await run({ kind: "sign_in_check", origin: api })
      const event = signInEventSchema.safeParse(firstJson(check.lines))
      if (check.exit.code !== 0 || !event.success || event.data.event !== "ready") return "absent"
      return route === "code" || event.data.via?.includes(route) === true ? "ready" : "outdated"
    }
    if (omo === "omo:present" && (await verb()) === "ready") pass("install", "already_installed", "skipped")
    else {
      const install = await run({ kind: "install" }, { timeoutSeconds: INSTALL_TIMEOUT_SECONDS })
      const after = install.exit.code === 0 ? await verb() : "absent"
      if (after === "outdated")
        throw new StepRefusal(
          "target_omo_outdated",
          "the omo on the target cannot take a device invite",
          "update omo on the target (omo update), or enroll with a code",
        )
      if (after !== "ready")
        throw new StepRefusal(
          "install_failed",
          "omo could not be installed on the target",
          "install omo on the target, then enroll again",
          {
            exit: install.exit.code,
          },
        )
      pass("install")
    }

    begin("account_state")
    const show = await run({ kind: "account_show", origin: api })
    if (show.exit.code === EXIT_KEYCHAIN_LOCKED)
      throw new StepRefusal(
        "credential_store_locked",
        "the target's credential store is locked",
        platform === "darwin"
          ? "unlock the target's login keychain, or turn on OmO's own keychain there (omo account store), then enroll again"
          : "unlock the target's Secret Service keyring, then enroll again",
      )
    if (show.exit.code === EXIT_KEYCHAIN_UNAVAILABLE || show.exit.code === EXIT_STORE_UNAVAILABLE)
      throw new StepRefusal(
        "credential_store_unavailable",
        "the target has no usable credential store",
        platform === "darwin"
          ? "make a keychain available to the target user, then enroll again"
          : "repair or stop the target user's Secret Service keyring (with none running, omo keeps the sign-in in a private file), then enroll again",
      )
    const state = showSchema.safeParse(firstJson(show.lines))
    if (!state.success)
      throw new StepRefusal(
        "internal_error",
        "the target's account interface gave no readable answer",
        "update omo on the target",
      )
    let device: EnrolledDevice | undefined
    let already = false
    if (state.data.signedIn) {
      const id = state.data.device.id
      if ((await ports.liveDeviceIds()).includes(id)) {
        device = { id, name: state.data.device.name, platform }
        already = true
        pass("account_state", "already_enrolled")
      } else if (await ports.isDeviceRevoked(id))
        throw new StepRefusal(
          "device_revoked_here",
          "the target holds a sign-in to a device this account revoked",
          "sign the target out, then enroll again",
          { deviceId: id },
        )
      else
        throw new StepRefusal(
          "signed_in_elsewhere",
          "the target is signed in to another account",
          "sign the target out of that account first, then enroll again",
        )
    } else pass("account_state", "signed_out")

    if (device === undefined) {
      begin("sign_in")
      let outcome: SignedInEvent
      if (request.via === "invite") {
        outcome = await signInWithInvite(session, request.deviceName)
        pass("sign_in", "invite")
      } else {
        const options = JSON.stringify({
          ...(request.deviceName === undefined ? {} : { deviceName: request.deviceName }),
          ...(request.replace === true ? { replace: true } : {}),
        })
        const signedIn = await signInWithCode(session, options, request.onUserCode)
        outcome = signedIn.event
        pass("sign_in", signedIn.workDirLeft ? "work_dir_left" : undefined)
      }
      device = { id: outcome.device.id, name: outcome.device.name, platform }

      begin("device_service")
      if (outcome.deviceService === "kept_off" || outcome.deviceService === "not_on")
        throw new StepRefusal(
          "device_service_off",
          "the target signed in but its device service is not on",
          outcome.deviceService === "kept_off"
            ? "turn remote sessions on for the target, then enroll again"
            : "start the target's device service, then enroll again",
          { deviceId: device.id },
        )
      pass("device_service", outcome.deviceService)
    }

    // Every SSH session above has exited before this point, so a device service that lives only as long as a login
    // session cannot be seen online here.
    begin("read_back")
    const deadline = ports.clock.now() + READ_BACK_DEADLINE_MS
    let seen: { listed: boolean; machine: MachineSighting["state"] | "absent" } = { listed: false, machine: "absent" }
    for (;;) {
      const [ids, machines] = await Promise.all([ports.liveDeviceIds(), ports.machines()])
      // Online-ness is read through this device's own device service: without it no wait can ever succeed, and the
      // fault is on this side, not the target's.
      if (machines === "unavailable")
        throw new StepRefusal(
          "device_service_unavailable",
          "this device's own device service is not running, so it cannot see the new machine come online",
          "start this device's device service, then enroll again",
          { deviceId: device.id, listed: ids.includes(device.id) },
        )
      if ("stopped" in machines) throw stoppedRefusal(machines.stopped, device.id)
      const machine = machines.find((row) => row.id === device.id)
      seen = { listed: ids.includes(device.id), machine: machine?.state ?? "absent" }
      if (seen.listed && seen.machine === "online") break
      if (ports.clock.now() >= deadline)
        throw new StepRefusal(
          "not_online_before_deadline",
          "the new device did not come online before the deadline",
          sessionBound
            ? "the target user's services stop when its login session ends: enable lingering for that user, then enroll again"
            : "check the target's device service, then enroll again",
          { deviceId: device.id, listed: seen.listed, machine: seen.machine, sessionBound },
        )
      begin("read_back")
      await ports.clock.sleep(READ_BACK_INTERVAL_MS, signal)
    }
    pass("read_back")
    return { kind: "enrolled", api, device, already, steps }
  } catch (error) {
    const refusal =
      error instanceof StepRefusal
        ? error
        : signal?.aborted === true
          ? cancelled()
          : new StepRefusal(
              "internal_error",
              "the enrollment failed unexpectedly",
              "enroll again; report it if it repeats",
              {
                name: error instanceof Error ? error.name : typeof error,
              },
            )
    pass(current, refusal.code, "refused")
    return {
      kind: "refused",
      api,
      step: current,
      code: refusal.code,
      message: refusal.reason,
      next_action: refusal.nextAction,
      ...(refusal.details === undefined ? {} : { details: refusal.details }),
      steps,
    }
  }
}
