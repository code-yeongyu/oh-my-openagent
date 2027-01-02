// Untrusted reply validators for the desktop private sync channel (desktop #5183 shared/desktopSyncPortSchema.ts).
// Chain parsing is not cryptographic verification; memory-core still verifies every record.
import { z } from "zod"

// Upper bound for every array in a sync-service reply (GHSA-mrhx-c7xc-m3w5: zod collects one issue per failing element, so an
// uncapped array lets an oversized reply cost unbounded memory). listEntries is unpaged and returns the whole chain, one row per
// push (pushes are debounced to one per 2 s), so a very long-lived busy account can eventually exceed this; paging listEntries is
// tracked separately. Until then an over-cap chain fails validation instead of being read in full.
export const SYNC_REPLY_MAX_ITEMS = 100_000

export const SyncInteger = z.number().int().min(0).max(Number.MAX_SAFE_INTEGER)
const SyncPrincipal = z.object({
  kind: z.literal("device"),
  id: z.string(),
  signing_public_key: z.string(),
  sealing_public_key: z.string(),
})
const author = z.union([SyncPrincipal, z.object({ kind: z.literal("recovery"), credential_id: z.string() })])
const SyncWrap = z.object({ epoch: SyncInteger, id: z.string(), wrap: z.string() })
const chainRowFields = {
  seq: SyncInteger,
  base_seq: SyncInteger,
  kind: z.enum(["batch", "keyring"]),
  account: z.string(),
  epoch: SyncInteger,
  author,
  digest: z.string(),
  link: z.string(),
  keyring_link: z.string().nullable(),
  record_sig: z.string(),
}
const SyncChainRow = z.object(chainRowFields)
const keyringRow = z.object({
  ...chainRowFields,
  kind: z.literal("keyring"),
  keyring_link: z.string(),
  body: z.record(z.string(), z.json()),
  wraps: z.array(SyncWrap).max(SYNC_REPLY_MAX_ITEMS),
})
const bodyFields = z.object({ kind: z.string(), account: z.string(), epoch: SyncInteger })
export const decodeSyncKeys = (input: unknown) =>
  z
    .object({ entries: z.array(keyringRow).max(SYNC_REPLY_MAX_ITEMS) })
    .parse(input)
    .entries.map((entry) => ({
      ...entry,
      body: { ...entry.body, ...bodyFields.parse(entry.body) },
    }))
export const decodeSyncEntries = (input: unknown) =>
  z.object({ entries: z.array(SyncChainRow).max(SYNC_REPLY_MAX_ITEMS) }).parse(input)
export const decodeRecoveryWraps = (input: unknown) =>
  z
    .object({
      wraps: z
        .array(
          z.object({
            record: z.object({ seq: SyncInteger, digest: z.string(), keyring_link: z.string() }),
            entry: SyncWrap,
          }),
        )
        .max(SYNC_REPLY_MAX_ITEMS),
    })
    .parse(input)
export const SyncPending = z.object({
  id: z.string(),
  account: z.string(),
  commitment: z.string(),
  answer: z.object({ principal: SyncPrincipal, approver_nonce: z.string() }).nullable().optional(),
  reveal: z.object({ principal: SyncPrincipal, joining_nonce: z.string() }).nullable().optional(),
  expires_at: SyncInteger,
})
export const decodeSyncPending = (input: unknown) => {
  const pending = SyncPending.parse(input)
  return { ...pending, answer: pending.answer ?? null, reveal: pending.reveal ?? null }
}
export const SyncDescriptor = z.object({
  genesis: z.enum(["supported", "unsupported"]),
  phraseGenesis: z.enum(["supported", "unsupported"]).optional(),
  phraseRecover: z.enum(["supported", "unsupported"]).optional(),
  // An unexpected value reads as absent: a garbled flag turns recovery off, never sync for this desktop.
  ceremonyIntent: z.enum(["enforced"]).optional().catch(undefined),
  // Likewise: a garbled flag leaves the account on the chain operations.
  deviceListKeys: z.enum(["supported"]).optional().catch(undefined),
  rpId: z.string().nullable(),
  userName: z.string().nullable(),
  serviceOrigin: z.string(),
  accountId: z.string(),
  serviceDeviceId: z.string(),
  syncPrincipalId: z.string(),
  generation: z.string(),
  incarnation: z.string(),
  publicKeys: z.object({ signing: z.string(), sealing: z.string() }),
})
export type SyncDescriptor = z.infer<typeof SyncDescriptor>
export const SyncDevices = z.object({
  devices: z
    .array(
      z.object({
        id: z.string(),
        name: z.string(),
        kind: z.enum(["desktop", "cli"]),
        platform: z.enum(["macos", "linux", "windows"]),
        createdAt: z.string(),
        lastSeenAt: z.string(),
        approximateLocation: z.string().optional(),
        current: z.boolean(),
        syncing: z.boolean(),
        revokedAt: z.string().nullable(),
        syncPrincipal: z.string().nullable(),
      }),
    )
    .max(SYNC_REPLY_MAX_ITEMS),
})
const reply = z.union([
  z.strictObject({ kind: z.literal("json"), status: SyncInteger, body: z.unknown() }),
  z.strictObject({ kind: z.literal("bytes"), status: SyncInteger, bytes: z.instanceof(Uint8Array) }),
])

export class DesktopSyncServiceError extends Error {
  override readonly name = "DesktopSyncServiceError"
  readonly code: string
  readonly status: number
  /** The refusal's `error.detail`, untrusted; read only through a typed decoder. */
  readonly detail: unknown
  constructor(code: string, status: number, detail?: unknown) {
    super(`Desktop sync service refused the request (${status}).`)
    this.code = code
    this.status = status
    this.detail = detail
  }
}
const errorCode = z.object({ error: z.object({ code: z.string(), detail: z.unknown().optional() }) })
export function requireSyncSuccess(input: unknown) {
  const response = reply.parse(input)
  if (response.status < 200 || response.status >= 300) {
    const parsed = response.kind === "json" ? errorCode.safeParse(response.body) : undefined
    const code = parsed?.success === true ? parsed.data.error.code : "unknown"
    if (response.status >= 500) throw new DesktopSyncServiceError("unavailable", response.status)
    throw new DesktopSyncServiceError(
      code,
      response.status,
      parsed?.success === true ? parsed.data.error.detail : undefined,
    )
  }
  return response
}
export function syncJson(input: unknown): unknown {
  const response = requireSyncSuccess(input)
  if (response.kind !== "json") throw new DesktopSyncServiceError("malformed_reply", response.status)
  return response.body
}
