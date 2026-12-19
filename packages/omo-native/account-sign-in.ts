import { z } from "zod"
import { serviceAccountsOpen } from "../account-core/src/accounts-gate"
import { accountSignIn } from "../account-core/src/calls/sign-in"
import { accountSignInCheck } from "../account-core/src/calls/sign-out"
import { DEVICE_INVITE } from "../account-core/src/device-invite"
import { pendingInviteKeysFile } from "../account-core/src/device-invite-redeem"
import {
  type InviteRedeemRefusal,
  type InviteSteps,
  inviteKeysStep,
  redeemInviteStep,
} from "../account-core/src/device-invite-sign-in"
import { CredentialStoreError, KeychainLockedError } from "../account-core/src/keystore"
import { AccountsUnreachable } from "../account-core/src/login-prelude"
import {
  MachineAlreadySignedIn,
  MachineCredentialUnreadable,
  MachineHeldByDeviceService,
} from "../account-core/src/machine-device"
import { ApiRefusal, deviceCodeSchema, RequestFailure } from "../account-core/src/protocol"
import { type Refusal, refusal, SIGN_IN_ROUTES, type SignInEvent } from "./account-sign-in-events"
import { finishSignIn as finish, type SignInVerbDependencies } from "./account-sign-in-finish"
import { ACCOUNT_EXIT } from "./account-show"
import type { MintedDeviceCode } from "../account-core/src/device-flow"

export type { DeviceServiceOutcome, SignInEvent, SignInRefusalCode } from "./account-sign-in-events"
export type { SignInVerbDependencies } from "./account-sign-in-finish"

// `omo account sign-in`: the sign-in as a machine interface for programs that drive it (the omo SDK, and an enrolling
// machine over SSH). Unlike the other account verbs it prints JSON lines, one object per line and nothing else on stdout:
// the device-code route prints `code` once, then exactly one of `signed_in` or `refused`; the invite route (#14368) prints
// `invite_keys` from its keys step and `signed_in` or `refused` from its redeem step. The user code and matching code
// appear only in the `code` event; the device code, an invite, tokens and keys never appear. Human text goes to stderr.

const USAGE =
  'omo account sign-in: use sign-in, or sign-in --stdin with one JSON line: {"deviceName"?: string, "replace"?: boolean, "startOver"?: true} or {"deviceName"?: string, "deviceCode": object}, {"via": "invite", "step": "keys", "deviceName"?: string} or {"via": "invite", "invite": string, "issuer": string}'

function createOptionsSchema() {
  const deviceNameSchema = z.string().trim().min(1).max(128)
  return z.union([
    z
      .object({
        deviceName: deviceNameSchema.optional(),
        replace: z.boolean().optional(),
        // #13858: the owner confirmed starting over a held uncertain refresh; omo refuses it while a device service
        // holds the device. Allowed with a caller-minted code: the app that drives the sign-in minted it.
        startOver: z.literal(true).optional(),
        // Set by the omo SDK root that started this verb and writes the call's custody records itself, so one sign-in is
        // recorded once. A program of the same user could set it; it could equally write the owner-only log itself.
        custodyRecordedByCaller: z.literal(true).optional(),
        // dori-web#3868: a device code the caller (the owner's desktop app) minted with its own token, so the service
        // records the caller's device as its starter. This sign-in only polls it; no token of the caller reaches omo.
        deviceCode: deviceCodeSchema.optional(),
      })
      .strict()
      // A replacement mints its own code; a code minted by the caller cannot also ask for one.
      .refine((options) => options.deviceCode === undefined || options.replace === undefined),
    z.object({ via: z.literal("invite"), step: z.literal("keys"), deviceName: deviceNameSchema.optional() }).strict(),
    z
      .object({
        via: z.literal("invite"),
        invite: z.string().regex(DEVICE_INVITE),
        // The issuer's shape and its binding to this machine's service are the redeem step's checks, answered as a refusal.
        issuer: z.string().min(1).max(512),
      })
      .strict(),
  ])
}
type Options = z.infer<ReturnType<typeof createOptionsSchema>>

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
  const parsed = createOptionsSchema().safeParse(raw)
  return parsed.success ? parsed.data : undefined
}

const finishSignIn = async (dependencies: SignInVerbDependencies, replacedDeviceId?: string): Promise<number> =>
  (await finish(dependencies, replacedDeviceId)) ? ACCOUNT_EXIT.ok : ACCOUNT_EXIT.failed

/** The refusals every route shares: this machine's state, its credential store and the service being reachable. */
function preconditionRefusal(error: unknown): Refusal | undefined {
  if (error instanceof MachineHeldByDeviceService)
    return refusal(
      "held_by_device_service",
      "this computer's device service holds the device, so omo did not start over",
      "sign in from the OmO desktop app on this computer to share it with omo",
    )
  if (error instanceof MachineAlreadySignedIn)
    return refusal("already_signed_in", "this machine already has an OmO sign-in", "use the existing sign-in")
  if (error instanceof KeychainLockedError)
    return refusal("credential_store_locked", "the credential store is locked", "unlock it, then sign in again")
  if (error instanceof MachineCredentialUnreadable || error instanceof CredentialStoreError)
    return refusal(
      "credential_store_unavailable",
      "the credential store could not be read or written",
      "make the system keychain available, then sign in again",
    )
  if (error instanceof AccountsUnreachable || error instanceof RequestFailure)
    return refusal("accounts_unreachable", "OmO accounts could not be reached", "check the connection, then retry")
  if (error instanceof ApiRefusal && (error.status === 429 || error.status >= 500))
    return refusal("accounts_unreachable", "OmO accounts are not answering", "retry in a few minutes", {
      status: error.status,
    })
  return undefined
}

const internalRefusal = (error: unknown): Refusal =>
  refusal("internal_error", "the sign-in failed", "retry; report it if it repeats", {
    name: error instanceof Error ? error.name : typeof error,
  })

// The invite route's redeem answers (#14368) in this verb's words; the invite is in none of them.
function redeemRefusal(refused: InviteRedeemRefusal): Refusal {
  switch (refused.reason) {
    case "keys_missing":
      return refusal("invite_keys_missing", "this machine holds no keys for an invite", "enroll again from the start")
    case "invites_unavailable":
      return refusal("invites_unavailable", "this OmO service takes no device invites", "enroll with a code instead")
    case "clock_skew":
      return refusal("clock_skew", "this machine's clock is off", "set the machine's clock, then enroll again")
    case "invite_refused":
      return refusal("invite_refused", "the device invite was refused", "enroll again for a new invite")
    case "issuer_mismatch":
      return refusal(
        "issuer_mismatch",
        "the invite names an issuer that is not this machine's OmO service",
        "enroll the machine against the account's own OmO service",
      )
    case "device_limit": {
      const { reason: _reason, ...counts } = refused
      const remove = "remove a device the account no longer uses, then enroll again"
      return refusal("device_limit", "the account has reached its device limit", remove, counts)
    }
    case "machine_exists": {
      const { reason: _reason, ...device } = refused
      const remove = "remove that device from the account, then enroll again"
      return refusal("machine_exists", "this machine already has a device on the account", remove, device)
    }
  }
}

function refuse(dependencies: SignInVerbDependencies, refused: Refusal, error?: unknown): number {
  // Only the error's class name: its message is never this module's own text, and on the invite route it could follow the
  // invite through a stack.
  if (refused.code === "internal_error" && error !== undefined)
    dependencies.error(`the sign-in failed (${error instanceof Error ? error.name : typeof error})`)
  dependencies.output(JSON.stringify(refused satisfies SignInEvent))
  return refused.code === "already_signed_in" ||
    refused.code === "held_by_device_service" ||
    refused.code === "machine_exists"
    ? ACCOUNT_EXIT.conflict
    : ACCOUNT_EXIT.failed
}

const inviteSteps = (dependencies: SignInVerbDependencies): InviteSteps => ({
  session: dependencies.session,
  deviceService: dependencies.deviceService,
  api: dependencies.api,
  pending: dependencies.pendingInviteKeys ?? pendingInviteKeysFile(dependencies.api, dependencies.home),
})

// The invite route's keys step: this machine's device keys, the private halves pending, the public key reported.
async function inviteKeys(dependencies: SignInVerbDependencies, name: string | undefined): Promise<number> {
  try {
    const keys = await inviteKeysStep(inviteSteps(dependencies), name)
    dependencies.output(JSON.stringify({ event: "invite_keys", ...keys } satisfies SignInEvent))
    return ACCOUNT_EXIT.ok
  } catch (error) {
    return refuse(dependencies, preconditionRefusal(error) ?? internalRefusal(error), error)
  }
}

// The invite route's redeem step: the invite from stdin goes into the redeem request and nowhere else.
async function redeemInvite(
  dependencies: SignInVerbDependencies,
  redeem: { readonly invite: string; readonly issuer: string },
): Promise<number> {
  let refused: InviteRedeemRefusal | undefined
  try {
    refused = await redeemInviteStep(inviteSteps(dependencies), {
      ...redeem,
      machineDigest: dependencies.machineDigest,
      now: (dependencies.now ?? Date.now)(),
    })
  } catch (error) {
    return refuse(dependencies, preconditionRefusal(error) ?? internalRefusal(error), error)
  }
  return refused === undefined ? finishSignIn(dependencies) : refuse(dependencies, redeemRefusal(refused))
}

// The device-code route: account.signIn's body (account-core calls/sign-in.ts), which writes its custody records unless
// the program that started this verb records the call.
async function signInWithCode(
  dependencies: SignInVerbDependencies,
  options: {
    readonly replace: boolean
    readonly startOver?: true
    readonly name?: string
    readonly custodyRecordedByCaller?: true
    readonly minted?: MintedDeviceCode
  },
): Promise<number> {
  const emit = (event: SignInEvent): void => dependencies.output(JSON.stringify(event))
  const signedIn = await accountSignIn(
    {
      api: dependencies.api,
      session: dependencies.session,
      store: dependencies.store,
      ...(dependencies.deviceService === undefined ? {} : { deviceService: dependencies.deviceService }),
      accountsOpen: serviceAccountsOpen(),
      setUpDeviceService: () =>
        dependencies.setUpDeviceService().catch((error: unknown) => {
          dependencies.error(
            `the device service setup failed (${error instanceof Error ? error.message : String(error)})`,
          )
          return "not_on" as const
        }),
      ...(dependencies.machineDigest === undefined ? {} : { machineDigest: dependencies.machineDigest }),
      ...(dependencies.now === undefined ? {} : { now: dependencies.now }),
      ...(dependencies.sleep === undefined ? {} : { sleep: dependencies.sleep }),
      ...(dependencies.custody === undefined || options.custodyRecordedByCaller === true
        ? {}
        : { custody: dependencies.custody }),
    },
    {
      method: "device_code",
      ...(options.name === undefined ? {} : { deviceName: options.name }),
      ...(options.minted === undefined ? {} : { minted: options.minted }),
      ...(options.startOver === true ? { startOver: true } : {}),
      onUserCode: (code) => emit({ event: "code", ...code }),
      // The SDK never removes a device to make room: the list goes back to the caller with the refusal.
      replaceDevice: async () => options.replace,
    },
  )
  if (signedIn.kind === "ok") {
    const { api, device, replacedDeviceId, deviceService } = signedIn.value
    emit({
      event: "signed_in",
      api,
      device,
      ...(replacedDeviceId === undefined ? {} : { replacedDeviceId }),
      deviceService: deviceService === "not_run" ? "not_on" : deviceService,
    })
    return ACCOUNT_EXIT.ok
  }
  if (signedIn.code === "accounts_closed") {
    dependencies.error(USAGE)
    return ACCOUNT_EXIT.invalid
  }
  if (signedIn.code === "cancelled")
    return refuse(dependencies, refusal("internal_error", "the sign-in was cancelled", "start a new sign-in"))
  const { code, message, next_action, details, cause } = signedIn
  if (code === "internal_error" && cause !== undefined)
    dependencies.error(cause instanceof Error ? cause.message : String(cause))
  return refuse(dependencies, refusal(code, message, next_action, details))
}

export function precheckSignInFlags(
  dependencies: Pick<SignInVerbDependencies, "output" | "error">,
  flags: readonly string[],
): number | undefined {
  // A probe for a program that drives this verb (enroll): it answers that the verb exists, the routes it takes, and
  // touches nothing.
  if (flags.length === 1 && flags[0] === "--check") {
    if (accountSignInCheck().ready)
      dependencies.output(JSON.stringify({ event: "ready", via: [...SIGN_IN_ROUTES] } satisfies SignInEvent))
    return ACCOUNT_EXIT.ok
  }
  if (flags.length > 1 || (flags.length === 1 && flags[0] !== "--stdin")) {
    dependencies.error(USAGE)
    return ACCOUNT_EXIT.invalid
  }
  return undefined
}

export async function runSignInVerb(dependencies: SignInVerbDependencies, flags: readonly string[]): Promise<number> {
  const early = precheckSignInFlags(dependencies, flags)
  if (early !== undefined) return early
  const options = await readOptions(flags, dependencies.readStdin)
  if (options === undefined) {
    dependencies.error(USAGE)
    return ACCOUNT_EXIT.invalid
  }
  if ("step" in options) return inviteKeys(dependencies, options.deviceName)
  if ("invite" in options) return redeemInvite(dependencies, { invite: options.invite, issuer: options.issuer })
  return signInWithCode(dependencies, {
    replace: options.replace === true,
    ...(options.startOver === true ? { startOver: true as const } : {}),
    ...(options.deviceName === undefined ? {} : { name: options.deviceName }),
    ...(options.custodyRecordedByCaller === undefined
      ? {}
      : { custodyRecordedByCaller: options.custodyRecordedByCaller }),
    ...(options.deviceCode === undefined ? {} : { minted: options.deviceCode }),
  })
}
