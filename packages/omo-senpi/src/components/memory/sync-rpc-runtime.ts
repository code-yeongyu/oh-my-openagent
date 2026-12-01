import { join } from "node:path"
import type { PhraseGate } from "@oh-my-opencode/memory-core/sync-engine"
import { createSyncRpcClaims } from "./sync-rpc-claims"
import { RetiredSyncOperation } from "./sync-rpc-operation"
import { createSyncRpcDispatcher } from "./sync-rpc-registration"
import type { SyncRpcWiringOptions } from "./sync-rpc-wiring"

export function createSyncRpcRuntime(options: SyncRpcWiringOptions, phraseGate: PhraseGate) {
  let warnedLegacy = false
  return createSyncRpcDispatcher({
    source: async () => {
      const account = await options.source()
      // A desktop selection that is unavailable is its own cause, never a missing account (#14472).
      if (account !== null && "kind" in account && account.kind === "unavailable")
        throw new RetiredSyncOperation(account.reason)
      // Legacy CLI sources cannot prove a captured generation. Only the selected source's
      // operation-capable branch may be used; there is deliberately no credential fallback.
      if (account !== null && "descriptor" in account && "forOperation" in account) return account
      // Say once why sync has no account when a source did answer (#13153).
      if (account !== null && !warnedLegacy) {
        warnedLegacy = true
        options.warn?.("memory sync source has no operation-capable account", { code: "legacy_source" })
      }
      return null
    },
    runtime: {
      enableSync: async (input) => (await import("#omo-memory-sync-runtime")).enableSync(input),
      disableSync: async (input) => (await import("#omo-memory-sync-runtime")).disableSync(input),
      deviceSync: async (input) => (await import("#omo-memory-sync-runtime")).readDeviceSync(input),
      joinAccount: async (input) => (await import("#omo-memory-sync-runtime")).joinAccount(input),
      approveDevice: async (input) => (await import("#omo-memory-sync-runtime")).approveDevice(input),
      phraseNoticeStatus: async (place) => (await import("#omo-memory-sync-runtime")).phraseNoticeStatus(place),
      acknowledgePhraseVoid: async (input) => (await import("#omo-memory-sync-runtime")).acknowledgePhraseVoid(input),
      recoverAccount: async (input) => {
        const runtime = await import("#omo-memory-sync-runtime")
        return runtime.recoverAndTurnOnSync({
          account: input.account,
          rpId: input.rpId,
          keyring: input.keyring,
          bridge: input.bridge,
          transport: input.chain,
          rejections: runtime.createRejectionCounter(),
          stateDir: input.pinDir,
          method: input.method,
          serviceDeviceId: input.serviceDeviceId,
          pairing: input.pairing,
          authority: input.authority,
          signal: input.signal,
          onSwitchFailed: input.onSwitchFailed,
        })
      },
      recoveryStatus: async (input) =>
        (await import("#omo-memory-sync-runtime")).readRecoveryStatus({
          transport: input.chain,
          account: input.account,
          stateDir: input.pinDir,
          deviceId: input.deviceId,
        }),
    },
    claims: createSyncRpcClaims(join(options.memoryRoot, "runtime", "sync-rpc-claims")),
    pinDir: options.pinDir,
    signal: options.signal,
    syncStatus: options.syncStatus,
    ...(options.stopSync === undefined ? {} : { stopSync: options.stopSync }),
    ...(options.resumeSync === undefined ? {} : { resumeSync: options.resumeSync }),
    phraseGate,
    ...(options.warn === undefined ? {} : { warn: options.warn }),
  })
}
