import { recoverAndTurnOnSync } from "../memory-core/src/sync/account/recover-sync.ts"
import { createRejectionCounter } from "../memory-core/src/sync/crypto/rejection.ts"
import { createRecoveryBridge } from "../memory-core/src/sync/recovery/bridge.ts"
import type { PasskeyAuthenticator } from "../memory-core/src/sync/recovery/ports.ts"
import { loadWriteHold } from "../memory-core/src/sync/recovery/write-hold.ts"
import { EXIT_UNSUPPORTED_HERE, type SyncCommandDependencies } from "./sync-cli"
import type { SyncContext } from "./sync-context"
import { HELD_WRITES, RECOVER_ELSEWHERE, recoverRefusal } from "./sync-recover-guidance"
import {
  agentMarkerSet,
  controllingTerminalAvailable,
  lazyTerminalSurface,
  openControllingTerminal,
} from "./sync-phrase-tty"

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
// The same wording #14454 settled for a recovery whose switches failed: the cause, and a read-only join is not called a full recovery.
const recoveredSyncOff = (readOnly: boolean, reason: string): string =>
  `${readOnly ? "This device can read your recovered memory" : "Your memory is recovered on this device"}, but memory sync could not be turned on (${reason}). Run \`omo sync enable\` to turn it on.`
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
      if (outcome.sync === "off") {
        dependencies.error(recoveredSyncOff(outcome.state !== "recovered", switchFailure))
        return 1
      }
      dependencies.output(outcome.state === "recovered" ? RECOVERED : RECOVERED_READ_ONLY)
      return 0
    }
    const refusal = recoverRefusal(outcome)
    dependencies.error(refusal.message)
    if ((await loadWriteHold(context.pinDir, context.account)).held) dependencies.error(HELD_WRITES)
    return refusal.elsewhereOnly ? EXIT_UNSUPPORTED_HERE : 1
  } finally {
    surface.done()
  }
}
