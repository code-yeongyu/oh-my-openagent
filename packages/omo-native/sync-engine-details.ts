import { z } from "zod"

import type { EngineSync, EngineSyncDetails } from "../omo-senpi/src/components/omo-sdk/sync-types"

// The engine's answer to the `omo.memory.sync.state` observing read (#14456), parsed once at this boundary. Only the
// fields `omo sync status` shows are kept, typed by the SDK's EngineSync; the engine answers the allow-list in omo-senpi
// memory/sync-state-read.ts.

const engineSync: z.ZodType<EngineSync> = z.object({
  state: z.enum(["never_synced", "synced", "paused", "failing", "unavailable"]),
  lastSyncedAtISO: z.string().optional(),
  appliedWhileOffline: z.number().int().nonnegative().optional(),
  unavailable: z.object({ code: z.string(), reason: z.string() }).optional(),
  failure: z.object({ kind: z.string(), reason: z.string(), action: z.string() }).optional(),
  held: z.object({ keys: z.array(z.string()), reason: z.string(), action: z.string() }).optional(),
})

const answered = z.object({ success: z.literal(true), data: z.object({ sync: engineSync.nullable() }) })
const refused = z.object({ success: z.literal(false), error: z.string(), errorCode: z.string().optional() })


export const SYNC_STATE_READ = "omo.memory.sync.state"

export function engineSyncDetails(reply: unknown): EngineSyncDetails | { readonly unreadable: string } {
  const ok = answered.safeParse(reply)
  if (ok.success) return { kind: "read", sync: ok.data.data.sync }
  const no = refused.safeParse(reply)
  if (!no.success) return { unreadable: "the engine host answered in an unexpected shape" }
  const code = no.data.errorCode ?? no.data.error
  if (code === "extension_runtime_unavailable") return { kind: "not_offered", reason: "no_session_loaded" }
  // An older engine refuses the record type itself (`unknown_command`), or (senpi with #7107 under an omo plugin that
  // registers no such read) the name.
  if (code === "unknown_command" || code === "unknown_observable_request")
    return { kind: "not_offered", reason: "engine_predates_read" }
  return { unreadable: `the engine host refused the read (${code})` }
}
