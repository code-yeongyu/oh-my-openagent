import { z } from "zod"
import type { AccountHttp, PairingHttp, RevocationView } from "@oh-my-opencode/memory-core/sync-engine"
import {
  parseRevocationView,
  phraseKeyBlockersOf,
  refusalBlockersOf,
} from "@oh-my-opencode/memory-core/sync-account-ports"
import type { SyncDevice } from "@oh-my-opencode/memory-core/sync-engine"
import {
  decodeRecoveryWraps,
  decodeSyncEntries,
  decodeSyncKeys,
  decodeSyncPending,
  DesktopSyncServiceError,
  SyncDevices,
  SyncInteger,
  SyncPending,
  SYNC_REPLY_MAX_ITEMS,
  syncJson,
  type SyncDescriptor,
} from "./desktopSyncPortSchema"

export type SyncServiceCall = (request: Readonly<Record<string, unknown>>) => Promise<unknown>
const pendingList = z.object({ pending: z.array(SyncPending).max(SYNC_REPLY_MAX_ITEMS) })
const appendReply = z.object({ seq: SyncInteger })
const stateReply = z.object({
  head: z.object({ seq: SyncInteger, link: z.string(), keyring_link: z.string() }),
  current_epoch: SyncInteger,
  rotation_pending: z.boolean(),
  accepts_phrase_keys: z.boolean().optional(),
  phrase_key_blockers: z.unknown().optional(),
})

type AppendRequest = Parameters<AccountHttp["appendKeys"]>[0]

/** Native chain/pairing values, not a fake HTTP adapter or a fabricated bearer. */
export function desktopSyncAccountPorts(
  call: SyncServiceCall,
  descriptor: SyncDescriptor,
): {
  readonly chain: AccountHttp
  readonly pairing: PairingHttp
  readonly devices: () => Promise<readonly SyncDevice[]>
  readonly revocationView: () => Promise<RevocationView>
} {
  const json = async (request: Readonly<Record<string, unknown>>) => syncJson(await call(request))
  const append = async (op: "appendKeys" | "recoveryJoin", request: AppendRequest) => {
    try {
      return { ok: true as const, seq: appendReply.parse(await json({ op, request })).seq }
    } catch (error) {
      if (!(error instanceof DesktopSyncServiceError) || error.status >= 500) throw error
      switch (error.code) {
        case "stale_base":
        case "rate_limited":
        case "not_found":
        case "phrase_keys_not_accepted": {
          const devices = refusalBlockersOf(error.code, error.detail)
          return { ok: false as const, reason: error.code, ...(devices.length > 0 ? { devices } : {}) }
        }
        default:
          return { ok: false as const, reason: "refused" as const }
      }
    }
  }
  return {
    chain: {
      listKeys: async () => decodeSyncKeys(await json({ op: "listKeys" })),
      listEntries: async () => decodeSyncEntries(await json({ op: "listEntries" })).entries,
      listEntriesAfter: async (after: number) =>
        decodeSyncEntries(await json({ op: "listEntriesAfter", after })).entries,
      listRecoveryWraps: async () => decodeRecoveryWraps(await json({ op: "listRecoveryWraps" })).wraps,
      async state() {
        const state = stateReply.parse(await json({ op: "state" }))
        return {
          head: state.head,
          currentEpoch: state.current_epoch,
          rotationPending: state.rotation_pending,
          acceptsPhraseKeys: state.accepts_phrase_keys === true,
          phraseKeyBlockers: phraseKeyBlockersOf(state.phrase_key_blockers),
        }
      },
      appendKeys: (request) => append("appendKeys", request),
      recoveryJoin: (request) => append("recoveryJoin", request),
    },
    pairing: {
      async openPending(account: string, commitment: string) {
        if (account !== descriptor.accountId) throw new DesktopSyncServiceError("refused", 403)
        return decodeSyncPending(await json({ op: "openPending", commitment }))
      },
      async readPending(id: string) {
        try {
          return decodeSyncPending(await json({ op: "readPending", id }))
        } catch (error) {
          if (error instanceof DesktopSyncServiceError && error.code === "not_found") return null
          throw error
        }
      },
      async listPending() {
        const { pending } = pendingList.parse(await json({ op: "listPending" }))
        return pending.map(decodeSyncPending)
      },
      answerPending: async (id, principal, nonce) =>
        decodeSyncPending(await json({ op: "answerPending", id, principal, nonce })),
      revealPending: async (id, principal, nonce) =>
        decodeSyncPending(await json({ op: "revealPending", id, principal, nonce })),
      async setAccountSync(enabled: boolean) {
        await json({ op: "setAccountSync", enabled })
      },
      async setDeviceSync(deviceId: string, enabled: boolean) {
        if (deviceId !== descriptor.serviceDeviceId) throw new DesktopSyncServiceError("refused", 403)
        await json({ op: "setDeviceSync", enabled })
      },
      // One request (#14093): desktop main asks the service for its typed confirmation and spends the token on the
      // switch itself, so the token never crosses this channel. A 4xx relayed from the service is its refusal. A main
      // older than the op cannot parse it and answers the channel's fixed refusal frame, which arrives here as
      // DesktopSyncRefused, not a service error, so it is rethrown and the sync RPC answers `unavailable` (#14150).
      async disableDeviceSync(deviceId: string) {
        if (deviceId !== descriptor.serviceDeviceId) throw new DesktopSyncServiceError("refused", 403)
        try {
          await json({ op: "disableDeviceSync" })
          return { ok: true as const }
        } catch (error) {
          if (!(error instanceof DesktopSyncServiceError) || error.status >= 500) throw error
          return { ok: false as const, code: error.code }
        }
      },
    },
    devices: async () => SyncDevices.parse(await json({ op: "devices" })).devices,
    // The rotator reads the raw reply: the strict SyncDevices schema refuses a row of an unknown kind or platform.
    revocationView: async () => parseRevocationView(await json({ op: "devices" })),
  }
}
