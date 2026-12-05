import { type RecoverSyncOutcome, recoverAndTurnOnSync } from "../memory-core/src/sync/account/recover-sync.ts"
import { createRejectionCounter } from "../memory-core/src/sync/crypto/rejection.ts"
import { createRecoveryBridge } from "../memory-core/src/sync/recovery/bridge.ts"
import type { PasskeyAuthenticator } from "../memory-core/src/sync/recovery/ports.ts"
import { loadWriteHold } from "../memory-core/src/sync/recovery/write-hold.ts"
import type { SyncContext } from "./sync-context"
import { lazyTerminalSurface, openControllingTerminal, type PhraseTerminal } from "./sync-phrase-tty"

// The recovery of sync.recover (#15212, over the one engine of #14464): the phrase is typed at the controlling terminal,
// which this port owns (security design 5.1: no phrase argument and no sink), and never leaves it.

export type RecoveryResult = {
  readonly outcome: RecoverSyncOutcome
  readonly switchError?: unknown
  /** A refused recovery left this device with a write hold on record (#15423). */
  readonly heldWrites?: true
}

export type RecoveryPort = (context: SyncContext) => Promise<RecoveryResult>

// No passkey authenticator outside the desktop app: phrase recovery is the only key source a terminal can drive.
const noPasskeys: PasskeyAuthenticator = {
  prfSupported: false,
  create: async () => null,
  assert: async () => null,
  discover: async () => null,
  signalRemoved: async () => "unsupported",
}

export const deviceRecovery =
  (open: () => PhraseTerminal | null = openControllingTerminal): RecoveryPort =>
  async (context) => {
    const surface = lazyTerminalSurface(open, context.account)
    let switchError: unknown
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
          switchError = error
        },
      })
      if (!outcome.ok)
        return (await loadWriteHold(context.pinDir, context.account)).held ? { outcome, heldWrites: true } : { outcome }
      return switchError === undefined ? { outcome } : { outcome, switchError }
    } finally {
      surface.done()
    }
  }
