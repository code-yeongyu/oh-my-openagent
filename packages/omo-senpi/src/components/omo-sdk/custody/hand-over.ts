import type { CredentialStore } from "@oh-my-opencode/account-core"
import type { CustodyLog } from "@oh-my-opencode/account-core/calls/custody-log"
import {
  accountHandOver,
  type HandedOver,
  type HandOverDependencies,
  type HandOverInput,
  type TerminalDestination as DeliveredTerminal,
} from "@oh-my-opencode/account-core/calls/hand-over"
import { openControllingTerminal, type PhraseTerminal } from "../../../../../omo-native/sync-phrase-tty.ts"
import type { OmoFailure, OmoValue } from "../contract"
import { OMO_CODE_REGISTRY } from "../contract/codes"
import {
  type Admitted,
  type Confirmed,
  classifyTerminal,
  confirmCode,
  showOnce,
  type TerminalDestination,
} from "../terminal-check/check"
import { TERMINAL_HOSTS, type TerminalHosts } from "../terminal-check/hosts"
import type { ConfirmPorts, TerminalPorts } from "../terminal-check/ports"
import { realConfirmPorts } from "../terminal-check/os/confirm-ports"
import { realTerminalPorts } from "../terminal-check/os/index"

// account.credentials.handOver over this device's real terminal (security design 5.2), loaded only after the root's
// boundary admits the principal. The controlling terminal is opened once steps 1-3 admit it, for steps 4 and 5, and
// closed whatever happens: a terminal the check refuses is never put into raw mode and none of its keystrokes are read.
// No peer verifier exists yet (no code-signing allowlist has been ruled), so a peer destination is refused before the
// store is read; the core's peer order is in place for when one is.

type Env = Readonly<Record<string, string | undefined>>

const failed = (
  code: keyof typeof OMO_CODE_REGISTRY,
  message: string,
  details: Record<string, unknown>,
): OmoFailure => ({
  kind: "error",
  error: { code, message, next_action: OMO_CODE_REGISTRY[code].next_action, details },
})

type Outcome = Awaited<ReturnType<typeof accountHandOver>>

// The terminal check names the holder by process; the destination record flattens it, with no host process for a
// virtual console.
const deliveredTo = (destination: TerminalDestination): DeliveredTerminal => ({
  kind: "terminal",
  tty: destination.tty,
  session_id: destination.session_id,
  leader_pid: destination.leader.pid,
  leader_started_at: destination.leader.started_at,
  host_identity: destination.host.identity,
  ...("pid" in destination.host
    ? { host_pid: destination.host.pid, host_started_at: destination.host.started_at }
    : {}),
  uid: destination.uid,
})

function answerOf(outcome: Outcome): OmoValue<HandedOver> {
  if (outcome.kind === "ok") return outcome
  switch (outcome.code) {
    case "terminal_not_admitted":
      return failed("sender_not_allowed", "This needs you at a terminal this device admits.", {
        reason: outcome.reason,
        step: outcome.step,
        ...(outcome.holder_class === undefined ? {} : { holder_class: outcome.holder_class }),
      })
    case "peer_not_admitted":
      return failed("sender_not_allowed", "That process is not one this device hands a sign-in to.", {
        destination: "peer",
        reason: outcome.reason,
      })
    case "signed_out":
      return failed("signed_out", "No one is signed in on this device.", {})
    case "audit_unavailable":
      return failed("internal_error", "The custody log could not be written, so nothing was handed over.", {
        reason: "audit_unavailable",
      })
  }
}

/** The terminal check's three seams: steps 1-3's ports, the host list, and the terminal steps 4-5 run on. */
export type TerminalSeams = {
  readonly ports: () => Promise<TerminalPorts>
  readonly hosts: TerminalHosts
  /** Opens the terminal for the code and the display, or null when there is none; `close` ends it. */
  readonly open: () => { readonly ports: ConfirmPorts; readonly close: () => void } | null
}

const realSeams = (env: Env): TerminalSeams => ({
  ports: () => realTerminalPorts(env),
  hosts: TERMINAL_HOSTS,
  open: () => {
    const terminal: PhraseTerminal | null = openControllingTerminal()
    return terminal === null ? null : { ports: realConfirmPorts(terminal), close: () => terminal.close() }
  },
})

export async function custodyHandOver(options: {
  readonly env: Env
  readonly store: Pick<CredentialStore, "read">
  readonly custody: CustodyLog
  readonly input: HandOverInput
  /** This device's real terminal unless a test passes its own. */
  readonly terminal?: TerminalSeams
}): Promise<OmoValue<HandedOver>> {
  // A peer destination is refused here, before any port is built or touched: no verifier exists yet (#15761).
  if (options.input.destination.kind === "peer") {
    await options.custody.refused("account.credentials.handOver", "peer_not_admitted").catch(() => false)
    return answerOf({ kind: "refused", code: "peer_not_admitted", reason: "no_peer_verifier" })
  }
  const seams = options.terminal ?? realSeams(options.env)
  let terminal: ReturnType<TerminalSeams["open"]> | undefined
  // The terminal check's own admission and confirmation are kept as it issued them: showOnce accepts only the very
  // confirmation confirmCode returned, so the core is handed a copy shaped for its destination record.
  let admission: Admitted | undefined
  let confirmation: Confirmed | undefined
  const refusedAt = (step: 1 | 4) =>
    ({ admitted: false, code: "terminal_not_admitted", step, reason: "no_controlling_terminal" }) as const
  const deps: HandOverDependencies = {
    terminal: {
      classify: async () => {
        const classified = await classifyTerminal(await seams.ports(), seams.hosts)
        if (!classified.admitted) return classified
        terminal = seams.open()
        if (terminal === null) return refusedAt(1)
        admission = classified
        return { admitted: true, destination: deliveredTo(classified.destination) }
      },
      confirm: async (admitted) => {
        const open = terminal
        if (!open || admission === undefined) return refusedAt(4)
        const confirmed = await confirmCode(admission, open.ports)
        if (!confirmed.admitted) return confirmed
        confirmation = confirmed
        return { ...admitted, confirmed: true }
      },
      show: async (_confirmed, render) => {
        const open = terminal
        return !open || confirmation === undefined ? "closed" : showOnce(confirmation, open.ports, render)
      },
    },
    peer: { open: async () => ({ verified: false, reason: "no_peer_verifier" }) },
    read: () => options.store.read(),
    custody: options.custody,
  }
  try {
    return answerOf(await accountHandOver(deps, options.input))
  } finally {
    terminal?.close()
  }
}
