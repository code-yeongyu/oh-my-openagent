import { recoverAndTurnOnSync } from "../memory-core/src/sync/account/recover-sync.ts"
import { createRejectionCounter } from "../memory-core/src/sync/crypto/rejection.ts"
import { createRecoveryBridge } from "../memory-core/src/sync/recovery/bridge.ts"
import type { PasskeyAuthenticator } from "../memory-core/src/sync/recovery/ports.ts"
import { EXIT_UNSUPPORTED_HERE, type SyncCommandDependencies } from "./sync-cli"
import type { SyncContext } from "./sync-context"
import {
  agentMarkerSet,
  controllingTerminalAvailable,
  lazyTerminalSurface,
  openControllingTerminal,
} from "./sync-phrase-tty"

const RECOVER_ELSEWHERE =
  "Recovering memory with your passkey runs in the OmO desktop app, which can use the passkey on this computer. " +
  "On a machine without it, approve this device from a device that already syncs: run `omo sync enable` here, then `omo sync approve` there."

// The CLI has no passkey authenticator: phrase recovery is the only key source it can drive.
const noPasskeys: PasskeyAuthenticator = {
  prfSupported: false,
  create: async () => null,
  assert: async () => null,
  discover: async () => null,
  signalRemoved: async () => "unsupported",
}

const RECOVER_YOURSELF = "Run `omo sync recover` yourself in a terminal."
const RECOVERED = "Your memory is recovered on this device and memory sync is on."
// The same wording #14454 settled for a recovery whose switches failed: the cause, and the way to turn sync on.
const recoveredSyncOff = (reason: string): string =>
  `Your memory is recovered on this device, but memory sync could not be turned on (${reason}). Run \`omo sync enable\` to turn it on.`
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

export async function recover(dependencies: SyncCommandDependencies, context: SyncContext): Promise<number> {
  const surface = lazyTerminalSurface(dependencies.terminal ?? openControllingTerminal, context.account)
  let switchFailure = "unknown error"
  try {
    const outcome = await recoverAndTurnOnSync({
      account: context.account,
      rpId: "",
      keyring: context.keyring,
      bridge: createRecoveryBridge(noPasskeys, context.keyring, { phraseSurface: surface }),
      transport: context.chain,
      rejections: createRejectionCounter(),
      stateDir: context.pinDir,
      method: "phrase",
      serviceDeviceId: context.serviceDeviceId,
      pairing: context.pairing,
      authority: context.authority,
      onSwitchFailed: (error) => {
        switchFailure = error instanceof Error ? error.message : "unknown error"
      },
    })
    if (outcome.ok) {
      if (outcome.state === "joined-read-only") {
        dependencies.output(RECOVERED_READ_ONLY)
        return 0
      }
      if (outcome.sync === "off") {
        dependencies.error(recoveredSyncOff(switchFailure))
        return 1
      }
      dependencies.output(RECOVERED)
      return 0
    }
    switch (outcome.reason) {
      case "already-member":
        dependencies.error(
          "This device is already part of your memory sync. Run `omo sync enable` instead of recovering.",
        )
        return 1
      case "cancelled":
        dependencies.error("Recovery was cancelled. Nothing changed.")
        return 1
      case "no-recovery-key":
        dependencies.error(`This account has no recovery phrase. ${RECOVER_ELSEWHERE}`)
        return EXIT_UNSUPPORTED_HERE
      case "history-incomplete":
        dependencies.error(
          "That recovery phrase does not match this account's history. Your account history looks incomplete; check the phrase, or recover from another device.",
        )
        return 1
      default:
        dependencies.error(`Recovery did not complete (${outcome.reason}). Nothing secret was stored.`)
        return 1
    }
  } finally {
    surface.done()
  }
}
