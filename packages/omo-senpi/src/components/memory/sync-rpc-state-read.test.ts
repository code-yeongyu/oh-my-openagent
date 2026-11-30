import { expect, test } from "bun:test"
import type { MemoryRpcSync } from "./memory-rpc-sync"
import { SYNC_STATE_READ } from "./sync-rpc-contract"
import type { SyncRpcRegistration } from "./sync-rpc-ports"
import { wireSyncRpc } from "./sync-rpc-wiring"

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

  const observable = [...registered].filter(([, entry]) => entry.observe !== undefined).map(([name, entry]) => [name, entry.observe])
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
