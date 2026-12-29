import type { RecoverSyncOutcome } from "../memory-core/src/sync/account/recover-sync.ts"
import { WRITE_HOLD_NEXT_STEP } from "../memory-core/src/sync/recovery/write-hold.ts"

type Refusal = Extract<RecoverSyncOutcome, { readonly ok: false }>
type PinReason = "pin-conflict" | "pin-corrupt"

const APPROVE_ELSEWHERE =
  "approve this device from a device that already syncs: run `omo sync enable` here, then `omo sync approve` there."
export const RECOVER_ELSEWHERE =
  "Recovering memory with your passkey runs in the OmO desktop app, which can use the passkey on this computer. " +
  `On a machine without it, ${APPROVE_ELSEWHERE}`

const AGAIN = "Run `omo sync recover` again."
const LATER = "Run `omo sync recover` again later."
const PERSISTS = `If it keeps failing, ${APPROVE_ELSEWHERE}`
const PASSKEY_ONLY = `This recovery needs a passkey, which this CLI cannot use. ${RECOVER_ELSEWHERE}`
const UNVERIFIED = `The account history the service sent could not be verified with your recovery phrase, so this device did not join. ${LATER} ${PERSISTS}`
const JOIN_REFUSED = `The sync service refused this device's join. ${AGAIN} ${PERSISTS}`

/** Exactly one cause-and-next-step line per refusal reason (#15424); the compiler rejects a reason left out. */
const GUIDANCE: Record<Exclude<Refusal["reason"], PinReason>, string> = {
  "already-member": "This device is already part of your memory sync. Run `omo sync enable` instead of recovering.",
  cancelled: "Recovery was cancelled. Nothing changed; run `omo sync recover` again when you are ready.",
  "no-recovery-key": `This account has no recovery phrase. ${RECOVER_ELSEWHERE}`,
  "history-incomplete": `That recovery phrase matches none this account enrolled, or the account history this device read is missing it. Check that it is this account's phrase and run \`omo sync recover\` again; if it is, ${APPROVE_ELSEWHERE}`,
  "not-enrolled": `The account history has no enrolled recovery key this device can use. Instead, ${APPROVE_ELSEWHERE}`,
  "too-many-recovery-keys": `This account has more recovery keys than OmO can check, so your phrase could not be tried. Instead, ${APPROVE_ELSEWHERE}`,
  "approval-required": PASSKEY_ONLY,
  "no-prf": PASSKEY_ONLY,
  "no-user-verification": PASSKEY_ONLY,
  "key-mismatch": UNVERIFIED,
  "countersign-mismatch": UNVERIFIED,
  unverified: UNVERIFIED,
  "wrap-unbound": UNVERIFIED,
  "bad-device": `This device's sync keys do not match its identity, so it cannot join. ${LATER} ${PERSISTS}`,
  "wrap-refused": `The memory key sealed for this device could not be opened. ${AGAIN} ${PERSISTS}`,
  "recovery-expired": `The recovery session expired before it finished. ${AGAIN}`,
  "rp-mismatch": `The passkey that answered belongs to another sign-in site, so it cannot recover this account. ${AGAIN} ${PERSISTS}`,
  "too-many-attempts": "Too many tries. Wait a minute, then run `omo sync recover` again.",
  unavailable: `The sync service could not be reached or could not serve your account history. ${LATER}`,
  rate_limited:
    "The sync service is limiting requests right now. Wait a few minutes, then run `omo sync recover` again.",
  stale_base: `Your account changed on another device while this device was joining. ${AGAIN}`,
  not_found: JOIN_REFUSED,
  refused: JOIN_REFUSED,
  "join-refused": JOIN_REFUSED,
  "join-unconfirmed": `The service accepted this device's join, but a fresh read does not show it, so other devices may see a join that never completed. ${AGAIN} ${PERSISTS}`,
  phrase_keys_not_accepted: `The sync service is not accepting recovery phrase records for this account right now. ${LATER}`,
}

const PIN_CAUSE: Record<PinReason, string> = {
  "pin-conflict":
    "The account history the service sent does not start from the root this device already trusts, so recovery stopped.",
  "pin-corrupt": "This device's stored trust record for this account cannot be read, so recovery stopped.",
}

/** Reasons whose only way forward is on another surface: the CLI answers them with its unsupported-here exit. */
const ELSEWHERE_ONLY: ReadonlySet<Refusal["reason"]> = new Set([
  "no-recovery-key",
  "approval-required",
  "no-prf",
  "no-user-verification",
])

export const recoverRefusal = (refusal: Refusal): { readonly message: string; readonly elsewhereOnly: boolean } => ({
  message:
    refusal.reason === "pin-conflict" || refusal.reason === "pin-corrupt"
      ? `${PIN_CAUSE[refusal.reason]} Next step: ${refusal.next}.`
      : GUIDANCE[refusal.reason],
  elsewhereOnly: ELSEWHERE_ONLY.has(refusal.reason),
})

export const HELD_WRITES = `This device has a write hold on record for this account. ${WRITE_HOLD_NEXT_STEP}`
