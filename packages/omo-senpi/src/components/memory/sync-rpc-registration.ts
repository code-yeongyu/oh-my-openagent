import { boundedServiceFloor } from "@oh-my-opencode/memory-core/sync-account-ports"
import { z } from "zod"
import { syncRpcHandlerFailure, syncRpcUntrusted, type SyncRpcVerb } from "./sync-rpc-contract"
import { createSyncRpcCoordinator } from "./sync-rpc-coordinator"
import { syncErrorFields } from "./sync-rpc-operation"
import { deviceListFeature, runSyncKeys } from "./sync-rpc-keys"
import { recoverFeature } from "./sync-rpc-recover"
import type { SyncRpcContext, SyncRpcOptions } from "./sync-rpc-ports"

const empty = z.object({}).strict()
const enableRequest = z.object({ method: z.enum(["passkey", "phrase"]).optional() }).strict()
const recoverRequest = z.object({ method: z.enum(["passkey", "phrase"]) }).strict()
const acknowledgeRequest = z
  .object({
    notice: z.literal("phrase_void"),
    purpose: z.enum(["genesis", "enroll", "rotate"]),
    credentialId: z.string().min(1).optional(),
  })
  .strict()
const listDevice = z.object({ device_id: z.string().min(1).max(256), sealing_key: z.string().length(43) }).strict()
const keysRequest = z.discriminatedUnion("action", [
  z.object({ action: z.enum(["enable", "refresh", "pairing_code", "confirm_pairing"]) }).strict(),
  z.object({ action: z.literal("add"), device: listDevice }).strict(),
  z.object({ action: z.literal("remove"), deviceId: z.string().min(1).max(256) }).strict(),
])
const FEATURES = ["enable-method", "phrase-genesis", "acknowledge", "disable"] as const
const WITHOUT_PHRASE = FEATURES.filter((f) => f !== "phrase-genesis")

/** One fresh floor read through the signed-in account's own chain; anything but "on" withholds the feature. */
const phraseGenesisOffered = async (
  coordinator: ReturnType<typeof createSyncRpcCoordinator>,
  context: SyncRpcContext | undefined,
  options: SyncRpcOptions,
): Promise<boolean> => {
  const gate = options.phraseGate
  if (gate?.enabled !== true || gate.serviceFloor === undefined || context === undefined) return false
  // The creation gate's own bounded, shape-checked read, so a hung service cannot hold features and the bounds never drift.
  const answer = await coordinator.read(context, (ports) => boundedServiceFloor(gate, ports.chain))
  return answer === "on"
}
const approval = z.discriminatedUnion("action", [
  z.object({ action: z.literal("begin"), pendingId: z.string().min(1) }).strict(),
  z
    .object({ action: z.literal("confirm"), pendingId: z.string().min(1), code: z.string().regex(/^[0-9]{6}$/) })
    .strict(),
  z.object({ action: z.literal("decline"), pendingId: z.string().min(1) }).strict(),
])
const device = z.object({
  id: z.string(),
  name: z.string(),
  kind: z.enum(["desktop", "cli"]),
  platform: z.enum(["macos", "linux", "windows"]),
  createdAt: z.string().datetime({ offset: true }),
  lastSeenAt: z.string().datetime({ offset: true }),
  approximateLocation: z.string().optional(),
  current: z.boolean(),
  syncing: z.boolean(),
  revokedAt: z.string().datetime({ offset: true }).nullable(),
  syncPrincipal: z.string().nullable(),
})

export function createSyncRpcDispatcher(options: SyncRpcOptions) {
  const coordinator = createSyncRpcCoordinator(options)
  return {
    coordinator,
    async dispatch(verb: SyncRpcVerb, data: unknown, context?: SyncRpcContext) {
      if (!coordinator.check(context)) return syncRpcUntrusted()
      try {
        if (verb === "approve") {
          const parsed = approval.safeParse(data)
          if (!parsed.success) return { kind: "refused", reason: "Invalid approval request." }
          return await coordinator.approve(context, parsed.data)
        }
        if (verb === "enable") {
          const parsed = enableRequest.safeParse(data)
          if (!parsed.success) return { kind: "refused", reason: "Invalid enable request." }
          const { method } = parsed.data
          return await coordinator.enable(context, method === undefined ? {} : { method })
        }
        if (verb === "recover") {
          const parsed = recoverRequest.safeParse(data)
          if (!parsed.success) return { kind: "refused", reason: "Invalid recover request." }
          return await coordinator.recover(context, parsed.data)
        }
        if (verb === "keys") {
          const parsed = keysRequest.safeParse(data)
          if (!parsed.success) return { kind: "refused", reason: "Invalid keys request." }
          return await coordinator.read(context, (ports, account) => runSyncKeys(ports, account, parsed.data))
        }
        if (verb === "acknowledge") {
          const parsed = acknowledgeRequest.safeParse(data)
          if (!parsed.success) return { kind: "refused", reason: "Invalid acknowledge request." }
          const { credentialId, ...rest } = parsed.data
          return await coordinator.acknowledge(context, credentialId === undefined ? rest : { ...rest, credentialId })
        }
        if (!empty.safeParse(data).success) return { kind: "refused", reason: "This request takes no parameters." }
        switch (verb) {
          case "features": {
            // Phrase genesis is listed only while the service accepts phrase keys for this account (#14432).
            const base = (await phraseGenesisOffered(coordinator, context, options)) ? FEATURES : WITHOUT_PHRASE
            return {
              features: [
                ...base,
                ...((await recoverFeature(options)) ? ["recover"] : []),
                ...((await deviceListFeature(options)) ? ["device-list"] : []),
              ],
            }
          }
          case "status":
            return await coordinator.status(context)
          case "disable":
            return await coordinator.disable(context)
          case "pending":
            return await coordinator.read(context, async (ports) => ({
              pending: (await ports.pairing.listPending()).map((row) => ({
                id: row.id,
                expiresAt: row.expires_at,
                answered: row.answer !== null,
                revealed: row.reveal !== null,
              })),
            }))
          case "devices":
            return await coordinator.read(context, async (ports) => ({
              devices: z.array(device).parse(await ports.devices()),
            }))
        }
      } catch (error) {
        options.warn?.(`memory sync ${verb} unavailable`, {
          path: verb,
          code: "handler_failed",
          ...syncErrorFields(error),
        })
        return syncRpcHandlerFailure()
      }
    },
  }
}
