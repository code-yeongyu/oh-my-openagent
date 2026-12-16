import type { Credentials } from "../protocol"
import type { CustodyLog } from "./custody-log"
import { type CallOutcome, ok, refusedWith } from "./outcome"

// account.credentials.handOver (security design 5.2, slice A1d). The order is the security contract. To a terminal:
// classify (steps 1-3), the custody log's started record (unwritable: nothing moves), the confirmation code (step 4),
// then the store is read and the value shown once (step 5). To a peer: the channel is opened and the peer verified
// before the store is read. The value never reaches the answer, a refusal or the log. The terminal check is a port: this
// core imports no edition package (amendment 8); the SDK passes the terminal-check core in.

type Device = { readonly id: string; readonly name: string }

/** The terminal by identity (security design 8.2's destination record), as the SDK contract's DeliveredTo has it. */
export type TerminalDestination = {
  readonly kind: "terminal"
  readonly tty: string
  readonly session_id: number
  readonly leader_pid: number
  readonly leader_started_at: string
  readonly host_identity: string
  readonly host_pid?: number
  readonly host_started_at?: string
  readonly uid: number
}
export type PeerDestination = {
  readonly kind: "peer"
  readonly executable_identity: string
  readonly pid: number
  readonly started_at: string
  readonly allowlist_entry: string
}

export type TerminalRefusal = {
  readonly admitted: false
  readonly code: "terminal_not_admitted"
  readonly step: 1 | 2 | 3 | 4
  readonly reason: string
  readonly holder_class?: string
}
type Admitted = { readonly admitted: true; readonly destination: TerminalDestination }
type Confirmed = Admitted & { readonly confirmed: true }

export type HandOverDependencies = {
  readonly terminal: {
    readonly classify: () => Promise<Admitted | TerminalRefusal>
    readonly confirm: (admitted: Admitted) => Promise<Confirmed | TerminalRefusal>
    readonly show: (confirmed: Confirmed, render: (write: (text: string) => void) => void) => Promise<unknown>
  }
  readonly peer: {
    readonly open: (peer: { readonly pid: number; readonly started_at: string }) => Promise<
      | {
          readonly verified: true
          readonly identity: PeerDestination
          readonly write: (record: string) => Promise<void>
        }
      | { readonly verified: false; readonly reason: string }
    >
  }
  /** Reads this device's stored credential, or null when no one is signed in. */
  readonly read: () => Promise<Credentials | null>
  readonly custody: CustodyLog
}

export type HandOverInput = {
  readonly what: "access_token" | "stored_credential"
  readonly destination:
    { readonly kind: "terminal" } | { readonly kind: "peer"; readonly pid: number; readonly started_at: string }
}

export type HandOverRefusal =
  | Omit<TerminalRefusal, "admitted">
  | { readonly code: "peer_not_admitted"; readonly reason: string }
  | { readonly code: "signed_out" }
  | { readonly code: "audit_unavailable" }

export type HandedOver = {
  readonly delivered: true
  readonly device: Device
  readonly expires_at: string
  readonly destination: TerminalDestination | PeerDestination
}

const CAPABILITY = "account.credentials.handOver"

const withoutAdmitted = ({ admitted: _admitted, ...refusal }: TerminalRefusal) => refusal

// The record a person reads on the terminal or the peer takes over: the token with its expiry and device, or all of it.
const recordOf = (what: HandOverInput["what"], stored: Credentials): string =>
  what === "access_token"
    ? JSON.stringify({
        access_token: stored.accessToken,
        expires_at: stored.accessTokenExpiresAt,
        device: { id: stored.device.id, name: stored.device.name },
      })
    : JSON.stringify(stored)

const handedOver = (stored: Credentials, destination: HandedOver["destination"]): HandedOver => ({
  delivered: true,
  device: { id: stored.device.id, name: stored.device.name },
  expires_at: stored.accessTokenExpiresAt,
  destination,
})

async function toTerminal(
  deps: HandOverDependencies,
  what: HandOverInput["what"],
): Promise<CallOutcome<HandedOver, HandOverRefusal>> {
  let delivered: HandedOver
  const classified = await deps.terminal.classify()
  if (!classified.admitted) {
    await deps.custody.refused(CAPABILITY, classified.code).catch(() => false)
    return refusedWith(withoutAdmitted(classified))
  }
  const operation = await deps.custody.begin(CAPABILITY)
  if (!operation.recorded) return refusedWith({ code: "audit_unavailable" as const })
  try {
    const confirmed = await deps.terminal.confirm(classified)
    if (!confirmed.admitted) {
      await operation.end("refused", confirmed.code)
      return refusedWith(withoutAdmitted(confirmed))
    }
    const stored = await deps.read()
    if (stored === null) {
      await operation.end("refused", "signed_out")
      return refusedWith({ code: "signed_out" as const })
    }
    const record = recordOf(what, stored)
    await deps.terminal.show(confirmed, (write) => write(record))
    delivered = handedOver(stored, confirmed.destination)
  } catch (error) {
    await operation.end("failed", "not_delivered")
    throw error
  }
  // Past the delivery, a terminal record that cannot be written never turns it into "not delivered": the value was shown.
  await operation.end("ok").catch(() => false)
  return ok(delivered)
}

async function toPeer(
  deps: HandOverDependencies,
  what: HandOverInput["what"],
  peer: { readonly pid: number; readonly started_at: string },
): Promise<CallOutcome<HandedOver, HandOverRefusal>> {
  let delivered: HandedOver
  const channel = await deps.peer.open(peer)
  if (!channel.verified) {
    await deps.custody.refused(CAPABILITY, "peer_not_admitted").catch(() => false)
    return refusedWith({ code: "peer_not_admitted" as const, reason: channel.reason })
  }
  const operation = await deps.custody.begin(CAPABILITY)
  if (!operation.recorded) return refusedWith({ code: "audit_unavailable" as const })
  try {
    const stored = await deps.read()
    if (stored === null) {
      await operation.end("refused", "signed_out")
      return refusedWith({ code: "signed_out" as const })
    }
    await channel.write(recordOf(what, stored))
    delivered = handedOver(stored, channel.identity)
  } catch (error) {
    await operation.end("failed", "not_delivered")
    throw error
  }
  await operation.end("ok").catch(() => false)
  return ok(delivered)
}

export function accountHandOver(
  deps: HandOverDependencies,
  input: HandOverInput,
): Promise<CallOutcome<HandedOver, HandOverRefusal>> {
  return input.destination.kind === "terminal"
    ? toTerminal(deps, input.what)
    : toPeer(deps, input.what, input.destination)
}
