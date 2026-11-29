import { deviceServiceHost } from "@oh-my-opencode/device-service-core"
import { z } from "zod"
import type { UserCode } from "../account/sign-in"
import { type EnrolledDevice, type EnrollOutcome, type EnrollStep, type StepReceipt, StepRefusal } from "./outcome"
import { type EnrollRequest, requestProblem } from "./request"
import { type RemoteProgram, remoteCommand, SIGN_IN_EXITED, writeOptionsCommand } from "./remote"
import { targetFailure, type TargetExecResult } from "./target"

export type { EnrollCode, EnrollOutcome, EnrollStep, StepReceipt } from "./outcome"
export type { EnrollRequest } from "./request"
export type { SshDestination } from "./ssh-target"
export type { EnrollTarget, TargetExecOptions, TargetExecResult } from "./target"
export { sshTarget } from "./ssh-target"

export type EnrollClock = {
  readonly now: () => number
  readonly sleep: (ms: number, signal?: AbortSignal) => Promise<void>
}

export type MachineSighting = { readonly id: string; readonly state: "online" | "offline" }

export type EnrollPorts = {
  /** The account service origin this device signs in to; the target signs in to the same one. */
  readonly origin: string
  /** This account's live device ids, read with the caller's own sign-in. */
  readonly liveDeviceIds: () => Promise<readonly string[]>
  readonly isDeviceRevoked: (id: string) => Promise<boolean>
  /** This device's own device service's view of the account's machines; "unavailable" when that service is not running. */
  readonly machines: () => Promise<readonly MachineSighting[] | "unavailable">
  readonly clock: EnrollClock
}

// The read-back's deadline only: the device service's first install on a new machine can take minutes
// (omo-native/remote-bootstrap.ts), so a shorter wait would report a machine that is about to come online as failed.
export const READ_BACK_DEADLINE_MS = 300_000
const READ_BACK_INTERVAL_MS = 5_000
const SIGN_IN_POLL_MS = 1_000
// The device code lives 600 s on the service; the sign-in verb answers approval_expired by then. Past this the target's
// sign-in is stopped and the enrollment refused, so a target that stopped writing cannot hold the call forever.
const SIGN_IN_DEADLINE_MS = 660_000
const INSTALL_TIMEOUT_SECONDS = 900

const showSchema = z.union([
  z.object({ signedIn: z.literal(true), device: z.object({ id: z.string().min(1), name: z.string().min(1) }) }),
  z.object({ signedIn: z.literal(false) }),
])
const signInEventSchema = z.discriminatedUnion("event", [
  z.object({ event: z.literal("ready") }),
  z.object({
    event: z.literal("code"),
    verificationUri: z.string().url(),
    userCode: z.string().min(1),
    matchingCode: z.string().min(1),
    expiresAt: z.string().min(1),
  }),
  z.object({
    event: z.literal("signed_in"),
    device: z.object({ id: z.string().min(1), name: z.string().min(1) }),
    replacedDeviceId: z.string().min(1).optional(),
    deviceService: z.enum(["on", "kept_off", "not_on", "background"]),
  }),
  z.object({
    event: z.literal("refused"),
    code: z.string(),
    details: z.record(z.string(), z.unknown()).optional(),
  }),
])
type SignInEvent = z.infer<typeof signInEventSchema>

// The account interface's exits for a credential store (omo-native account-show.ts ACCOUNT_EXIT).
const EXIT_KEYCHAIN_LOCKED = 7
const EXIT_KEYCHAIN_UNAVAILABLE = 8
const EXIT_STORE_UNAVAILABLE = 9

const parseJson = (line: string): unknown => {
  try {
    return JSON.parse(line)
  } catch {
    return undefined
  }
}

type Run = { readonly lines: readonly string[]; readonly exit: { readonly code: number | undefined } }

const linesOf = (text: string): readonly string[] =>
  text
    .split("\n")
    .map((line) => line.replace(/\r$/, ""))
    .filter((line) => line !== "")

const SIGN_IN_REFUSALS: Readonly<Record<string, readonly [StepRefusal["code"], string, string]>> = {
  approval_expired: ["approval_expired", "the code expired before it was approved", "enroll again for a new code"],
  approval_denied: ["approval_denied", "the sign-in was denied", "enroll again if that was a mistake"],
  device_limit: [
    "device_limit",
    "the account has reached its device limit",
    "remove a device the account no longer uses, then enroll again",
  ],
  machine_exists: [
    "machine_exists",
    "the target machine already has a device on this account",
    "enroll again with replace: true to replace it",
  ],
  accounts_unreachable: [
    "accounts_unreachable",
    "the target could not reach OmO accounts",
    "check the target's network",
  ],
  already_signed_in: [
    "signed_in_elsewhere",
    "the target is already signed in",
    "sign the target out, then enroll again",
  ],
  credential_store_locked: [
    "credential_store_locked",
    "the target's credential store is locked",
    "unlock the target's keychain, then enroll again",
  ],
  credential_store_unavailable: [
    "credential_store_unavailable",
    "the target has no usable credential store",
    "make a system keychain available on the target, then enroll again",
  ],
}

export async function enrollDevice(request: EnrollRequest, ports: EnrollPorts): Promise<EnrollOutcome> {
  const steps: StepReceipt[] = []
  const api = ports.origin
  let current: EnrollStep = "request"
  const signal = request.signal
  const pass = (step: EnrollStep, note?: string, outcome: StepReceipt["outcome"] = "ok") =>
    steps.push({ step, outcome, ...(note === undefined ? {} : { note }) })
  const begin = (step: EnrollStep) => {
    current = step
    if (signal?.aborted === true) throw new StepRefusal("cancelled", "the enrollment was cancelled", "enroll again")
  }

  const { target } = request
  const reached = async <T>(call: () => Promise<T>): Promise<T> => {
    try {
      return await call()
    } catch (error) {
      if (signal?.aborted === true) throw new StepRefusal("cancelled", "the enrollment was cancelled", "enroll again")
      switch (targetFailure(error)) {
        case "host_unverified":
          throw new StepRefusal(
            "target_host_unverified",
            "the target's host key is unknown or changed",
            "check the host key out of band, add it to known hosts or pass its host key, then enroll again",
          )
        case "auth":
          throw new StepRefusal(
            "target_auth_failed",
            "the target refused this caller's credentials",
            "give the target a key or login it accepts, then enroll again",
          )
        default:
          throw new StepRefusal(
            "target_unreachable",
            "the target could not be reached",
            "check the target, then retry",
            {
              name: error instanceof Error ? error.name : typeof error,
            },
          )
      }
    }
  }
  const exec = (command: string, options: { readonly stdin?: string; readonly timeoutSeconds?: number } = {}) =>
    reached<TargetExecResult>(() => target.exec(command, options))
  const run = async (program: RemoteProgram, timeoutSeconds?: number): Promise<Run> => {
    const result = await exec(remoteCommand(program), timeoutSeconds === undefined ? {} : { timeoutSeconds })
    return { lines: linesOf(result.stdout), exit: { code: result.timedOut ? undefined : result.exitCode } }
  }
  let workDirLeft = false
  // The sign-in runs in a work dir that only the target user can read: its options arrive there through stdin, it writes
  // one JSON event per line, and enroll reads those lines until the verb's answer, handing the code to onUserCode once.
  const signInOnTarget = async (options: string): Promise<{ event?: SignInEvent; workDirLeft: boolean }> => {
    const made = await run({ kind: "work_dir" })
    const dir = made.lines[0]
    if (made.exit.code !== 0 || dir === undefined)
      throw new StepRefusal(
        "internal_error",
        "the target could not make a private work directory",
        "check the target's temporary directory, then enroll again",
      )
    let event: SignInEvent | undefined
    try {
      await exec(writeOptionsCommand(dir), { stdin: options })
      await reached(() => target.spawn(remoteCommand({ kind: "sign_in", origin: api, dir })))
      const deadline = ports.clock.now() + SIGN_IN_DEADLINE_MS
      let shown = false
      for (;;) {
        const poll = await run({ kind: "sign_in_poll", dir })
        for (const line of poll.lines) {
          const parsed = signInEventSchema.safeParse(parseJson(line))
          if (!parsed.success) continue
          if (parsed.data.event === "code" && !shown) {
            shown = true
            const { event: _event, ...code } = parsed.data
            await request.onUserCode(code satisfies UserCode)
          } else if (parsed.data.event === "signed_in" || parsed.data.event === "refused") event = parsed.data
        }
        if (event !== undefined || poll.lines.includes(SIGN_IN_EXITED)) break
        if (ports.clock.now() >= deadline)
          throw new StepRefusal("approval_expired", "the code was not approved in time", "enroll again for a new code")
        begin("sign_in")
        await ports.clock.sleep(SIGN_IN_POLL_MS, signal)
      }
    } finally {
      // The work dir holds the user code until it is removed; a target that cannot be reached for this leaves it, and
      // the step says so instead of the cleanup's failure replacing the sign-in's answer.
      const cleaned = await target.exec(remoteCommand({ kind: "clean_up", dir })).then(
        (result) => result.exitCode === 0,
        () => false,
      )
      if (!cleaned) workDirLeft = true
    }
    return { ...(event === undefined ? {} : { event }), workDirLeft }
  }
  const firstJson = (lines: readonly string[]): unknown => {
    for (const line of lines) {
      const value = parseJson(line)
      if (value !== undefined) return value
    }
    return undefined
  }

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
    const hasVerb = async () => {
      const check = await run({ kind: "sign_in_check", origin: api })
      const event = signInEventSchema.safeParse(firstJson(check.lines))
      return check.exit.code === 0 && event.success && event.data.event === "ready"
    }
    if (omo === "omo:present" && (await hasVerb())) pass("install", "already_installed", "skipped")
    else {
      const install = await run({ kind: "install" }, INSTALL_TIMEOUT_SECONDS)
      if (install.exit.code !== 0 || !(await hasVerb()))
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
      const options = JSON.stringify({
        ...(request.deviceName === undefined ? {} : { deviceName: request.deviceName }),
        ...(request.replace === true ? { replace: true } : {}),
      })
      const signedIn = await signInOnTarget(options)
      const outcome = signedIn.event
      if (outcome === undefined)
        throw new StepRefusal("internal_error", "the target's sign-in ended without an answer", "enroll again")
      if (outcome.event === "refused") {
        // The code comes from the target: only the table's own entries count, never an inherited object member.
        const mapped = Object.hasOwn(SIGN_IN_REFUSALS, outcome.code) ? SIGN_IN_REFUSALS[outcome.code] : undefined
        const devices = outcome.code === "device_limit" ? outcome.details?.["devices"] : undefined
        if (mapped === undefined) throw new StepRefusal("internal_error", "the target's sign-in failed", "enroll again")
        throw new StepRefusal(mapped[0], mapped[1], mapped[2], devices === undefined ? undefined : { devices })
      }
      if (outcome.event !== "signed_in")
        throw new StepRefusal("internal_error", "unexpected sign-in answer", "enroll again")
      pass("sign_in", signedIn.workDirLeft ? "work_dir_left" : undefined)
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
          ? new StepRefusal("cancelled", "the enrollment was cancelled", "enroll again")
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
