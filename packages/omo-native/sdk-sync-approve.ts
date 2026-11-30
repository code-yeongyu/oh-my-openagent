import { randomBytes } from "node:crypto"

import {
  approveDevice,
  type ApproveOutcome,
  type CeremonyClock,
  type PendingApproval,
} from "../memory-core/src/sync/account/index.ts"
import type { OmoFailure } from "../omo-senpi/src/components/omo-sdk/contract/failure.ts"
import type { SyncContext } from "./sync-context"

// sync.approve and sync.confirmApproval (#14957, the SDK contract owner's two-step ruling of 2026-11-29, #15552): the
// approving member's half of the pairing ceremony split at the one point where a person must compare the codes. The
// first call answers the waiting device and runs the ceremony until the code exists, then hands back the code, an
// opaque single-use token and the request's expiry; nothing is appended to the account's chain until the token comes
// back with accept. A token lives only in the root that issued it, so it is bound to this device and this principal.

export type ApprovePort = (
  context: SyncContext,
  pendingId: string,
  confirmCode: (code: string) => Promise<boolean>,
  signal?: AbortSignal,
) => Promise<ApproveOutcome>

export interface Approving {
  readonly run: ApprovePort
  readonly clock: Pick<CeremonyClock, "now">
  /** Calls `fire` once the clock reaches `atMs`, unless the returned cancel runs first; it never keeps the process alive. */
  readonly schedule: (atMs: number, fire: () => void) => () => void
}

const MAX_TIMER_MS = 2_147_483_647

export const deviceApprove = (clock: CeremonyClock): Approving => ({
  clock,
  run: (context, pendingId, confirmCode, signal) =>
    approveDevice({ ...context, clock, pendingId, confirmCode, ...(signal === undefined ? {} : { signal }) }),
  // setTimeout fires at once past 2^31-1 ms, so a far expiry waits in steps of that size.
  schedule: (atMs, fire) => {
    let timer: ReturnType<typeof setTimeout> | undefined
    const arm = () => {
      const delay = atMs - clock.now()
      if (delay <= 0) return fire()
      timer = setTimeout(() => (delay > MAX_TIMER_MS ? arm() : fire()), Math.min(delay, MAX_TIMER_MS))
      timer.unref()
    }
    arm()
    return () => clearTimeout(timer)
  },
})

export type ApprovalReady = {
  readonly ready: true
  readonly device: string
  readonly code: string
  readonly token: string
  readonly expires_at: string
}

type Held = {
  readonly device: string
  readonly expiresAt: number
  readonly answer: (accept: boolean) => void
  readonly outcome: Promise<ApproveOutcome>
  readonly cancelExpiry: () => void
}

type Refuse = (code: OmoFailure["error"]["code"], message: string, next_action: string, details?: object) => OmoFailure

const refuser: Refuse = (code, message, next_action, details) => ({
  kind: "error",
  error: { code, message, next_action, ...(details === undefined ? {} : { details: { ...details } }) },
})

const AGAIN = "Run omo sync enable on the new device again, then call sync.approve."

const expired = (): OmoFailure =>
  refuser("approval_expired", "The request expired. Nothing was approved.", AGAIN, { reason: "expired" })

// memory-core's refusals (approve.ts) as closed classes with fixed sentences: an unknown reason is never echoed.
const REFUSALS: ReadonlyArray<{ readonly prefix: string; readonly reason: string; readonly sentence: string }> = [
  {
    prefix: "this device has not joined",
    reason: "not_member",
    sentence: "this device does not sync this account's memory",
  },
  {
    prefix: "this device is not a member",
    reason: "not_member",
    sentence: "this device does not sync this account's memory",
  },
  {
    prefix: "the joining device revealed keys",
    reason: "commitment_mismatch",
    sentence: "the new device revealed keys its request did not name",
  },
  {
    prefix: "this device cannot open",
    reason: "no_epoch_key",
    sentence: "this device cannot open the current memory key",
  },
  { prefix: "the service refused", reason: "service_refused", sentence: "the service refused the approval" },
  { prefix: "the account kept changing", reason: "busy", sentence: "the account kept changing while approving" },
]

function notApproved(outcome: ApproveOutcome & { readonly kind: "refused" }): OmoFailure {
  const known = REFUSALS.find((refusal) => outcome.reason.startsWith(refusal.prefix))
  return refuser("approval_denied", `Not approved: ${known?.sentence ?? "the approval was not accepted"}.`, AGAIN, {
    reason: known?.reason ?? "refused",
  })
}

const endedEarly = (outcome: ApproveOutcome): OmoFailure =>
  outcome.kind === "refused" ? notApproved(outcome) : expired()

export function pendingTarget(
  pending: readonly PendingApproval[],
  id: string | undefined,
): PendingApproval | OmoFailure {
  const waiting = pending.filter((row) => row.answer === null)
  const chosen =
    id === undefined ? (waiting.length === 1 ? waiting[0] : undefined) : waiting.find((row) => row.id === id)
  if (chosen !== undefined) return chosen
  if (waiting.length === 0)
    return refuser("not_found", "No device is waiting to join.", "Run omo sync enable on the new device first.")
  const candidates = waiting.map((row) => row.id)
  return id === undefined
    ? refuser("ambiguous_target", "More than one device is waiting to join.", "Call sync.approve with one id.", {
        candidates,
      })
    : refuser("not_found", "No device with that id is waiting to join.", "Call sync.approve with one id.", {
        candidates,
      })
}

const cancelledBeforeStart = (): OmoFailure =>
  refuser(
    "cancelled",
    "The call was cancelled before the approval started. Nothing was answered.",
    "Call sync.approve again.",
  )

export const approvalInProgress = (device: string): OmoFailure =>
  refuser(
    "conflict",
    "This device already has an approval waiting for your answer.",
    "Answer it with sync.confirmApproval, or wait until it expires, then call sync.approve again.",
    { reason: "approval_in_progress", device },
  )

export function createApprovalBook(approving: Approving) {
  const held = new Map<string, Held>()
  // A device is reserved from the moment its ceremony starts until that ceremony ends, so two calls for one device never
  // run two ceremonies, whether or not the first has its code yet.
  const reserved = new Set<string>()
  const release = (device: string, outcome: Promise<ApproveOutcome>) =>
    void outcome.then(
      () => reserved.delete(device),
      () => reserved.delete(device),
    )
  // An approval nobody answers is declined at the request's expiry, so its ceremony ends and its token is gone.
  const abandon = (token: string) => {
    const entry = held.get(token)
    if (entry === undefined) return
    held.delete(token)
    entry.answer(false)
  }
  return {
    holding: (device: string): boolean => reserved.has(device),
    start: async (
      context: SyncContext,
      device: string,
      expiresAt: number,
      signal?: AbortSignal,
    ): Promise<{ readonly kind: "ok"; readonly value: ApprovalReady } | OmoFailure> => {
      // A call cancelled before its ceremony starts answers nothing on the service and reserves nothing.
      // The signal is re-read after each await (cancelled), so a cancel that lands mid-ceremony is seen.
      const cancelled = (): boolean => signal?.aborted === true
      if (cancelled()) return cancelledBeforeStart()
      if (reserved.has(device)) return approvalInProgress(device)
      reserved.add(device)
      const decision = Promise.withResolvers<boolean>()
      const shown = Promise.withResolvers<string>()
      // A call cancelled before its code exists declines the code when it comes: nobody holds a token to answer it.
      const outcome = approving.run(
        context,
        device,
        async (code) => {
          shown.resolve(code)
          if (cancelled()) return false
          return decision.promise
        },
        signal,
      )
      release(device, outcome)
      const first = await Promise.race([
        shown.promise.then((code) => ({ code })),
        outcome.then(
          (ended) => ({ ended }),
          (error: unknown) => ({ error }),
        ),
      ])
      if ("error" in first) throw first.error
      if ("ended" in first) return endedEarly(first.ended)
      if (cancelled()) {
        decision.resolve(false)
        return endedEarly({ kind: "declined" })
      }
      // A request already past its expiry gets no token: the code is declined at once, so nothing waits on it.
      if (approving.clock.now() >= expiresAt) {
        decision.resolve(false)
        return expired()
      }
      const token = randomBytes(24).toString("base64url")
      // Stored before its timer is armed, so a timer that fires at once still finds the approval to decline.
      let cancelExpiry = (): void => undefined
      held.set(token, { device, expiresAt, answer: decision.resolve, outcome, cancelExpiry: () => cancelExpiry() })
      cancelExpiry = approving.schedule(expiresAt, () => abandon(token))
      return {
        kind: "ok",
        value: { ready: true, device, code: first.code, token, expires_at: new Date(expiresAt).toISOString() },
      }
    },
    confirm: async (
      token: string,
      accept: boolean,
    ): Promise<
      { readonly kind: "ok"; readonly value: { readonly approved: true; readonly device: string } } | OmoFailure
    > => {
      const entry = held.get(token)
      if (entry === undefined)
        return refuser(
          "not_found",
          "No approval is waiting for that token; it was already answered or never issued here.",
          "Call sync.approve again.",
        )
      entry.cancelExpiry()
      held.delete(token)
      if (approving.clock.now() >= entry.expiresAt) {
        entry.answer(false)
        await entry.outcome
        return expired()
      }
      entry.answer(accept)
      const outcome = await entry.outcome
      switch (outcome.kind) {
        case "approved":
          return { kind: "ok", value: { approved: true, device: entry.device } }
        case "declined":
          return refuser(
            "approval_denied",
            "Not approved. If the codes differed, someone may be intercepting the pairing; start again from the new device.",
            AGAIN,
            { reason: "declined" },
          )
        case "expired":
          return expired()
        case "refused":
          return notApproved(outcome)
      }
    },
  }
}
