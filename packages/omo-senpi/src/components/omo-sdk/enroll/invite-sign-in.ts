import type { MintAnswer, MintRefusalCode } from "@oh-my-opencode/omo-opencode/service-auth"
import {
  eventsOf,
  type RefusalEntry,
  type RefusalTable,
  refusalFrom,
  type SignedInEvent,
  TARGET_REFUSALS,
} from "./events"
import { StepRefusal } from "./outcome"
import type { TargetSession } from "./target-session"

// The invite route (#14368): the target makes its device keys and reports the public signing key, this device mints an
// invite for exactly that key (mintInvite, which proves this device's registered key), and the target redeems it. The
// invite exists only between the mint and the redeem: it goes to the target in the redeem's stdin and nowhere else, and
// no refusal, note or detail here carries it.

// The device service's first install on a new machine can take minutes (omo-native/remote-bootstrap.ts).
const REDEEM_TIMEOUT_SECONDS = 900

const AGAIN = "enroll again"

const MINT_REFUSALS: Readonly<Record<Exclude<MintRefusalCode, "invalid_response">, RefusalEntry>> = {
  invites_unavailable: [
    "invites_unavailable",
    "the account service takes no device invites",
    'enroll with a code (via: "code") instead',
  ],
  invites_off: [
    "invites_off",
    "device invites are turned off for this account",
    "turn device invites on for the account, or enroll with a code",
  ],
  email_unverified: [
    "email_unverified",
    "the account has no verified email address",
    "verify the account's email address, then enroll again",
  ],
  rate_limited: [
    "rate_limited",
    "this device minted too many invites",
    "wait details.retryAfterSeconds, then enroll again",
  ],
  device_limit: [
    "device_limit",
    "the account has reached its device limit",
    "revoke a device the account no longer uses (devices.revoke), then enroll again",
  ],
  key_known: ["key_known", "the account already knows the target's new key", AGAIN],
  device_revoked: ["signed_out", "this device was signed out of the account", "sign this device in again"],
  not_a_machine_device: [
    "not_a_machine_device",
    "only a signed-in CLI or desktop device with its registered key can invite a machine",
    "enroll from a signed-in CLI or desktop device",
  ],
  access_not_open: ["access_not_open", "the account's access to OmO is not open yet", "enroll once access is open"],
  clock_skew: ["clock_skew", "this device's clock is off", "set this device's clock, then enroll again"],
  signed_out: ["signed_out", "this device is not signed in", "sign this device in to OmO, then enroll again"],
  accounts_unreachable: [
    "accounts_unreachable",
    "this device could not reach OmO accounts",
    "check this device's network, then retry",
  ],
}

function mintRefusal(answer: Extract<MintAnswer, { kind: "refused" }>): StepRefusal {
  if (answer.code === "invalid_response")
    return new StepRefusal("internal_error", "the account service sent a mint answer enroll cannot read", "update omo")
  const [code, reason, next] = MINT_REFUSALS[answer.code]
  return new StepRefusal(code, reason, next, answer.details)
}

const REDEEM_REFUSALS: RefusalTable = {
  ...TARGET_REFUSALS,
  device_limit: [
    "device_limit",
    "the account has reached its device limit",
    "revoke a device the account no longer uses (devices.revoke), then enroll again",
  ],
  machine_exists: [
    "machine_exists",
    "the target machine already has a device on this account",
    "revoke that device (details.deviceId) with devices.revoke, then enroll again",
  ],
  invite_refused: ["invite_refused", "the account service refused the device invite", AGAIN],
  invites_unavailable: [
    "invites_unavailable",
    "the account service takes no device invites",
    'enroll with a code (via: "code") instead',
  ],
  clock_skew: ["clock_skew", "the target's clock is off", "set the target's clock, then enroll again"],
  issuer_mismatch: [
    "issuer_mismatch",
    "the target refused an invite whose issuer is not its own OmO service",
    "enroll the target against this account's OmO service",
  ],
}

/** Runs one invite step on the target and answers its one event; a refusal is thrown in enroll's words. */
async function inviteStep(session: TargetSession, options: object, timeoutSeconds?: number) {
  const ran = await session.run(
    { kind: "sign_in_stdin", origin: session.api },
    { stdin: JSON.stringify(options), ...(timeoutSeconds === undefined ? {} : { timeoutSeconds }) },
  )
  const event = eventsOf(ran.lines).find((parsed) => parsed.event !== "ready" && parsed.event !== "code")
  if (event?.event === "refused") throw refusalFrom(event, REDEEM_REFUSALS, ["used", "limit", "deviceId"])
  if (event === undefined)
    throw new StepRefusal("internal_error", "the target's sign-in ended without an answer", AGAIN, {
      timedOut: ran.exit.code === undefined,
    })
  return event
}

export async function signInWithInvite(session: TargetSession, deviceName: string | undefined): Promise<SignedInEvent> {
  const keys = await inviteStep(session, {
    via: "invite",
    step: "keys",
    ...(deviceName === undefined ? {} : { deviceName }),
  })
  if (keys.event !== "invite_keys") throw new StepRefusal("internal_error", "unexpected sign-in answer", AGAIN)
  const minted = await session.ports.mintInvite({
    signingKey: keys.signingKey,
    platform: keys.platform,
    name: keys.name,
  })
  if (minted.kind === "refused") throw mintRefusal(minted)
  session.begin("sign_in")
  const signedIn = await inviteStep(
    session,
    { via: "invite", invite: minted.invite, issuer: minted.issuer },
    REDEEM_TIMEOUT_SECONDS,
  )
  if (signedIn.event !== "signed_in") throw new StepRefusal("internal_error", "unexpected sign-in answer", AGAIN)
  return signedIn
}
