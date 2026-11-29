import type { SyncCore, SyncOffReason } from "./sdk-sync-core"
import { EXIT_UNSUPPORTED_HERE, type SyncCommandDependencies } from "./sync-cli"
import { agentMarkerSet, controllingTerminalAvailable } from "./sync-phrase-tty"

const RECOVER_ELSEWHERE =
  "Recovering memory with your passkey runs in the OmO desktop app, which can use the passkey on this computer. " +
  "On a machine without it, approve this device from a device that already syncs: run `omo sync enable` here, then `omo sync approve` there."

const RECOVER_YOURSELF = "Run `omo sync recover` yourself in a terminal."
const RECOVERED = "Your memory is recovered on this device and memory sync is on."
// The same wording #14454 settled for a recovery whose switches failed: the cause, and a read-only join is not called a full recovery.
const SYNC_OFF_REASON: Readonly<Record<SyncOffReason, string>> = {
  signed_out: "you are signed out",
  network: "the account service could not be reached",
  server_refused: "the account service refused it",
  read_failed: "the switch could not be set",
}
const recoveredSyncOff = (readOnly: boolean, reason: SyncOffReason): string =>
  `${readOnly ? "This device can read your recovered memory" : "Your memory is recovered on this device"}, but memory sync could not be turned on (${SYNC_OFF_REASON[reason]}). Run \`omo sync enable\` to turn it on.`
const RECOVERED_READ_ONLY =
  "This device can read your recovered memory, but another step is still pending before it can write. Run `omo sync recover` again later."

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

export async function recover(dependencies: SyncCommandDependencies, core: Pick<SyncCore, "recover">): Promise<number> {
  const answer = await core.recover({ confirm: async () => true })
  if (answer.kind === "ok") {
    const { sync, writable, sync_reason } = answer.value
    if (sync === "off") {
      dependencies.error(recoveredSyncOff(!writable, sync_reason ?? "read_failed"))
      return 1
    }
    dependencies.output(writable ? RECOVERED : RECOVERED_READ_ONLY)
    return 0
  }
  const { code, message, details } = answer.error
  switch (code) {
    case "conflict":
      dependencies.error(
        details?.["reason"] === "already_member"
          ? "This device is already part of your memory sync. Run `omo sync enable` instead of recovering."
          : "That recovery phrase does not match this account's history. Your account history looks incomplete; check the phrase, or recover from another device.",
      )
      return 1
    case "not_found":
      dependencies.error(`This account has no recovery phrase. ${RECOVER_ELSEWHERE}`)
      return EXIT_UNSUPPORTED_HERE
    case "sender_not_allowed":
      dependencies.error(RECOVER_YOURSELF)
      dependencies.error(RECOVER_ELSEWHERE)
      return EXIT_UNSUPPORTED_HERE
    case "service_refused":
      if (typeof details?.["reason"] === "string") {
        dependencies.error(`Recovery did not complete (${details["reason"]}). Nothing secret was stored.`)
        return 1
      }
      dependencies.error(message)
      return 1
    default:
      dependencies.error(message)
      return 1
  }
}
