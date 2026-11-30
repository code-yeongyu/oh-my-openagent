import type { RecoverSyncOutcome } from "../memory-core/src/sync/account/recover-sync.ts"
import { ANCHOR_NEXT_STEP } from "../memory-core/src/sync/crypto/anchor.ts"
import type { SyncCore, SyncOffReason } from "./sdk-sync-core"
import { EXIT_UNSUPPORTED_HERE, type SyncCommandDependencies } from "./sync-cli"
import { agentMarkerSet, controllingTerminalAvailable } from "./sync-phrase-tty"
import { HELD_WRITES, RECOVER_ELSEWHERE, recoverRefusal } from "./sync-recover-guidance"
import { runItInAnAdmittedTerminal } from "./admitted-terminals"

const RECOVER_YOURSELF = "Run `omo sync recover` yourself in a terminal."
const RECOVERED = "Your memory is recovered on this device and memory sync is on."
// The same wording #14454 settled for a recovery whose switches failed: the cause, and the way to turn sync on. The cause
// is the core's closed class (the SDK owner's ruling), never an error's text.
const SYNC_OFF_REASON: Readonly<Record<SyncOffReason, string>> = {
  signed_out: "you are signed out",
  network: "the account service could not be reached",
  server_refused: "the account service refused it",
  read_failed: "the switch could not be set",
}
const recoveredSyncOff = (reason: SyncOffReason): string =>
  `Your memory is recovered on this device, but memory sync could not be turned on (${SYNC_OFF_REASON[reason]}). Run \`omo sync enable\` to turn it on.`
// #15423: a read-only join keeps its write hold and sync stays off; a re-run on this device finishes the rotation.
const RECOVERED_READ_ONLY =
  "This device joined your memory, but its recovery is not finished yet, so memory sync stays off. Run `omo sync recover` again on this device to finish it."

/**
 * Checker LOW (#13337 @ e6ac0bca): recover refuses under an agent harness, CI or without a controlling terminal
 * BEFORE the signed-in context (credentials, session, device keyring) is loaded.
 */
export const recoverRefused = (dependencies: SyncCommandDependencies): boolean => {
  const env = dependencies.env ?? process.env
  if (!agentMarkerSet(env) && (dependencies.terminalAvailable ?? controllingTerminalAvailable)()) return false
  dependencies.error(RECOVER_YOURSELF)
  dependencies.error(RECOVER_ELSEWHERE)
  return true
}

type RecoveryRefusal = Extract<RecoverSyncOutcome, { readonly ok: false }>

// `omo sync recover` renders sync.recover (#15212). A refusal from the recovery engine carries the engine's own reason in
// details.recovery, so the verb keeps #15424's one cause-and-next-step line per reason and its exit codes.
export async function recover(dependencies: SyncCommandDependencies, core: Pick<SyncCore, "recover">): Promise<number> {
  const answer = await core.recover({ confirm: async () => true })
  if (answer.kind === "ok") {
    const { sync, writable, sync_reason } = answer.value
    if (!writable) {
      dependencies.output(RECOVERED_READ_ONLY)
      return 0
    }
    if (sync === "off") {
      dependencies.error(recoveredSyncOff(sync_reason ?? "read_failed"))
      return 1
    }
    dependencies.output(RECOVERED)
    return 0
  }
  const { code, message, details } = answer.error
  const engineReason = details?.["recovery"]
  if (typeof engineReason === "string") {
    const refusal = recoverRefusal({ ok: false, reason: engineReason, next: ANCHOR_NEXT_STEP } as RecoveryRefusal)
    dependencies.error(refusal.message)
    if (details?.["held_writes"] === true) dependencies.error(HELD_WRITES)
    return refusal.elsewhereOnly ? EXIT_UNSUPPORTED_HERE : 1
  }
  if (code === "sender_not_allowed") {
    // A holder the list does not admit learns which terminals do, from the list use names too (admitted-terminals.ts).
    dependencies.error(
      details?.["reason"] === "holder_unlisted" ? runItInAnAdmittedTerminal("`omo sync recover`") : RECOVER_YOURSELF,
    )
    dependencies.error(RECOVER_ELSEWHERE)
    return EXIT_UNSUPPORTED_HERE
  }
  dependencies.error(message)
  return 1
}
