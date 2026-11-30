import { expect, test } from "bun:test"
import type { MemoryRpcSync } from "./memory-rpc-sync"
import { SYNC_STATE_READ } from "./sync-rpc-contract"
import type { SyncRpcRegistration } from "./sync-rpc-ports"
import { wireSyncRpc } from "./sync-rpc-wiring"
import { syncStateRead } from "./sync-state-read"

type Registered = { readonly handler: Parameters<SyncRpcRegistration["handle"]>[1]; readonly observe?: string }

function wired(syncStatus: () => Promise<MemoryRpcSync | undefined>): Map<string, Registered> {
  const registered = new Map<string, Registered>()
  wireSyncRpc({
    rpc: {
      handle: (name, handler, options) =>
        registered.set(name, options?.observe === undefined ? { handler } : { handler, observe: options.observe }),
    },
    source: async () => null,
    memoryRoot: "",
    pinDir: "",
    signal: new AbortController().signal,
    syncStatus,
    logger: { error() {} },
  })
  return registered
}

// #14456: `omo sync status` reads the engine's sync state through senpi's read_extension_state, which reaches only a
// handler registered as observable and passes it no request context; every sync verb that acts stays unobservable.
test("#given the wired sync RPC #when its handlers are registered #then only the state read is observable, device-scoped", () => {
  const registered = wired(async () => undefined)

  const observable = [...registered]
    .filter(([, entry]) => entry.observe !== undefined)
    .map(([name, entry]) => [name, entry.observe])
  expect(observable).toEqual([[SYNC_STATE_READ, "device"]])
})

test("#given an engine that syncs, then one that does not #when the state read runs with no context #then it answers the snapshot, then null", async () => {
  let current: MemoryRpcSync | undefined = { state: "synced", lastSyncedAtISO: "2026-11-20T00:30:00.000Z" }
  const read = wired(async () => current).get(SYNC_STATE_READ)
  if (read === undefined) throw new Error("the state read was not registered")

  expect(await read.handler({}, undefined)).toEqual({ sync: current })
  current = undefined
  expect(await read.handler({}, undefined)).toEqual({ sync: null })
})

// #14456 security condition: the state read answers status only. Every field of a fully populated snapshot that is not
// on the allow-list (failure paths, keys and cause, and anything added later) must stay out of the answer.
test("#given a snapshot with every field, a failure cause, file paths and an unknown extra #when it is read #then only the allow-listed status fields come back", () => {
  const snapshot = {
    state: "paused",
    lastSyncedAtISO: "2026-11-20T00:30:00.000Z",
    appliedWhileOffline: 3,
    refused: { seq: 7, code: "signature_invalid" },
    unavailable: { code: "config_invalid", reason: "A setting is not valid.", variable: "OMO_MEMORY_SYNC_URL" },
    failure: {
      kind: "unknown",
      reason: "The push failed.",
      action: "Run omo sync status again later.",
      sinceISO: "2026-11-20T00:00:00.000Z",
      attempts: 2,
      paths: ["/home/someone/.omo/memory/agents/x/repo/notes/a.md"],
      keys: ["notes/a.md"],
      stuckKeys: ["notes/a.md"],
      limitBytes: 1024,
      cause: { errorClass: "Error", stage: "push" },
    },
    held: {
      keys: ["notes/big.md"],
      stuckKeys: [],
      limitBytes: 1024,
      reason: "It is over the size limit.",
      action: "Make it smaller.",
      sinceISO: "2026-11-20T00:00:00.000Z",
      attempts: 1,
    },
    phrase: "never",
    token: "never",
  } as unknown as MemoryRpcSync

  expect(syncStateRead(snapshot)).toEqual({
    sync: {
      state: "paused",
      lastSyncedAtISO: "2026-11-20T00:30:00.000Z",
      appliedWhileOffline: 3,
      refused: { seq: 7, code: "signature_invalid" },
      unavailable: { code: "config_invalid", reason: "A setting is not valid.", variable: "OMO_MEMORY_SYNC_URL" },
      failure: {
        kind: "unknown",
        reason: "The push failed.",
        action: "Run omo sync status again later.",
        sinceISO: "2026-11-20T00:00:00.000Z",
        attempts: 2,
      },
      held: {
        keys: ["notes/big.md"],
        stuckKeys: [],
        limitBytes: 1024,
        reason: "It is over the size limit.",
        action: "Make it smaller.",
        sinceISO: "2026-11-20T00:00:00.000Z",
        attempts: 1,
      },
    },
  })
})
