import { z } from "zod"
import { loginDevice } from "../omo-opencode/src/cli/service-auth/device-flow"
import { DEVICE_INVITE } from "../omo-opencode/src/cli/service-auth/device-invite"
import { deviceName, devicePlatform } from "../omo-opencode/src/cli/service-auth/device-name"
import { beginLogin } from "../omo-opencode/src/cli/service-auth/login-prelude"
import { advertisesMachineIdentity, readMachineDigest } from "../omo-opencode/src/cli/service-auth/machine-digest"
import type { ListedDevice } from "../omo-opencode/src/cli/service-auth/protocol"
import { refusalOf, SIGN_IN_ROUTES, type SignInEvent } from "./account-sign-in-events"
import { finishSignIn, type SignInVerbDependencies } from "./account-sign-in-finish"
import { inviteKeys, redeemInvite } from "./account-sign-in-invite"
import { ACCOUNT_EXIT } from "./account-show"

export type { DeviceServiceOutcome, SignInEvent, SignInRefusalCode } from "./account-sign-in-events"
export type { SignInVerbDependencies } from "./account-sign-in-finish"

// `omo account sign-in`: the sign-in as a machine interface for programs that drive it (the omo SDK, and an enrolling
// machine over SSH). Unlike the other account verbs it prints JSON lines, one object per line and nothing else on stdout:
// the device-code route prints `code` once, then exactly one of `signed_in` or `refused`; the invite route (#14368) prints
// `invite_keys` from its keys step and `signed_in` or `refused` from its redeem step. The user code and matching code
// appear only in the `code` event; the device code, an invite, tokens and keys never appear. Human text goes to stderr.

const USAGE =
  'omo account sign-in: use sign-in, or sign-in --stdin with one JSON line: {"deviceName"?: string, "replace"?: boolean}, {"via": "invite", "step": "keys", "deviceName"?: string} or {"via": "invite", "invite": string, "issuer": string}'

const deviceNameSchema = z.string().trim().min(1).max(128)
const optionsSchema = z.union([
  z.object({ deviceName: deviceNameSchema.optional(), replace: z.boolean().optional() }).strict(),
  z.object({ via: z.literal("invite"), step: z.literal("keys"), deviceName: deviceNameSchema.optional() }).strict(),
  z
    .object({
      via: z.literal("invite"),
      invite: z.string().regex(DEVICE_INVITE),
      issuer: z.string().regex(/^https?:\/\/[\x21-\x7e]+$/),
    })
    .strict(),
])
type Options = z.infer<typeof optionsSchema>

// The options arrive as one JSON line on stdin, never on the command line: a device name is the caller's text, an invite
// is a secret, and argv is visible to every process on the target. A refused line is never echoed.
async function readOptions(flags: readonly string[], readStdin: () => Promise<string>): Promise<Options | undefined> {
  if (flags.length === 0) return {}
  if (flags.length !== 1 || flags[0] !== "--stdin") return undefined
  const line = (await readStdin()).trim()
  if (line === "") return {}
  let raw: unknown
  try {
    raw = JSON.parse(line)
  } catch {
    return undefined
  }
  const parsed = optionsSchema.safeParse(raw)
  return parsed.success ? parsed.data : undefined
}

async function signInWithCode(
  dependencies: SignInVerbDependencies,
  options: { readonly replace: boolean; readonly name?: string },
): Promise<number> {
  const emit = (event: SignInEvent): void => dependencies.output(JSON.stringify(event))
  const { session, api } = dependencies
  let limitDevices: readonly ListedDevice[] | undefined
  let replacedDeviceId: string | undefined
  try {
    const health = await beginLogin(session, dependencies.deviceService, api)
    const digest = advertisesMachineIdentity(health)
      ? await (dependencies.machineDigest ?? readMachineDigest)()
      : undefined
    const result = await loginDevice(session, {
      name: options.name ?? deviceName(),
      platform: devicePlatform(),
      ...(digest === undefined ? {} : { machineDigest: digest }),
      ...(dependencies.now === undefined ? {} : { now: dependencies.now }),
      ...(dependencies.sleep === undefined ? {} : { sleep: dependencies.sleep }),
      show: (code) => emit({ event: "code", ...code }),
      // The SDK never removes a device to make room: the list goes back to the caller with the refusal.
      chooseDevice: async (devices) => {
        limitDevices = devices
        return null
      },
      replaceDevice: async () => options.replace,
    })
    replacedDeviceId = result.replacedDeviceId
  } catch (error) {
    const refused = refusalOf(error, limitDevices)
    if (refused.code === "internal_error") dependencies.error(error instanceof Error ? error.message : String(error))
    emit(refused)
    return refused.code === "already_signed_in" || refused.code === "machine_exists"
      ? ACCOUNT_EXIT.conflict
      : ACCOUNT_EXIT.failed
  }
  return finishSignIn(dependencies, replacedDeviceId)
}

export async function runSignInVerb(dependencies: SignInVerbDependencies, flags: readonly string[]): Promise<number> {
  // A probe for a program that drives this verb (enroll): it answers that the verb exists, the routes it takes, and
  // touches nothing.
  if (flags.length === 1 && flags[0] === "--check") {
    dependencies.output(JSON.stringify({ event: "ready", via: [...SIGN_IN_ROUTES] } satisfies SignInEvent))
    return ACCOUNT_EXIT.ok
  }
  const options = await readOptions(flags, dependencies.readStdin)
  if (options === undefined) {
    dependencies.error(USAGE)
    return ACCOUNT_EXIT.invalid
  }
  if ("step" in options) return inviteKeys(dependencies, options.deviceName)
  if ("invite" in options) return redeemInvite(dependencies, { invite: options.invite, issuer: options.issuer })
  return signInWithCode(dependencies, {
    replace: options.replace === true,
    ...(options.deviceName === undefined ? {} : { name: options.deviceName }),
  })
}
