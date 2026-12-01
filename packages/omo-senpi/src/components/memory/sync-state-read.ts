import type { MemoryRpcSync } from "./memory-rpc-sync"

// The `omo.memory.sync.state` observing read (#14456) answers STATUS ONLY: it is reachable through senpi's
// `read_extension_state` with no request context, so its answer is built field by field from this allow-list, never by
// passing the snapshot through. No key material, phrase, token, peer secret, failure cause or file system path can
// reach it; `held.keys` are the memory's own repository-relative keys, which the status line names.

export type SyncStateRead = {
  readonly state: MemoryRpcSync["state"]
  readonly lastSyncedAtISO?: string
  readonly appliedWhileOffline?: number
  readonly refused?: { readonly seq: number; readonly code: string }
  readonly unavailable?: { readonly code: string; readonly reason: string; readonly variable?: string }
  readonly failure?: {
    readonly kind: string
    readonly reason: string
    readonly action: string
    readonly sinceISO: string
    readonly attempts: number
  }
  readonly held?: {
    readonly keys: readonly string[]
    readonly stuckKeys: readonly string[]
    readonly limitBytes: number
    readonly reason: string
    readonly action: string
    readonly sinceISO: string
    readonly attempts: number
  }
}

export type SyncStateReadResponse = { readonly sync: SyncStateRead | null }

export function syncStateRead(sync: MemoryRpcSync | undefined): SyncStateReadResponse {
  if (sync === undefined) return { sync: null }
  const { refused, unavailable, failure, held } = sync
  return {
    sync: {
      state: sync.state,
      ...(sync.lastSyncedAtISO === undefined ? {} : { lastSyncedAtISO: sync.lastSyncedAtISO }),
      ...(sync.appliedWhileOffline === undefined ? {} : { appliedWhileOffline: sync.appliedWhileOffline }),
      ...(refused === undefined ? {} : { refused: { seq: refused.seq, code: refused.code } }),
      ...(unavailable === undefined
        ? {}
        : {
            unavailable: {
              code: unavailable.code,
              reason: unavailable.reason,
              ...(unavailable.variable === undefined ? {} : { variable: unavailable.variable }),
            },
          }),
      ...(failure === undefined
        ? {}
        : {
            failure: {
              kind: failure.kind,
              reason: failure.reason,
              action: failure.action,
              sinceISO: failure.sinceISO,
              attempts: failure.attempts,
            },
          }),
      ...(held === undefined
        ? {}
        : {
            held: {
              keys: [...held.keys],
              stuckKeys: [...held.stuckKeys],
              limitBytes: held.limitBytes,
              reason: held.reason,
              action: held.action,
              sinceISO: held.sinceISO,
              attempts: held.attempts,
            },
          }),
    },
  }
}
