import { describe, expect, test } from "bun:test"
import type { DesktopSyncEngineWire } from "./desktop-sync/desktopSyncAccount"
import { DesktopSyncRefused } from "./desktop-sync/desktopSyncProtocol"
import type { MemorySyncSelection } from "./desktop-sync/hostSelection"
import type { DeviceAccountSource } from "./device-session/account-source"
import { accountSourceFromSelection } from "./device-session/selected-account-source"
import type { SyncRpcRegistration } from "./sync-rpc-ports"
import { owner } from "./sync-rpc-test-support"
import { wireSyncRpc } from "./sync-rpc-wiring"

const cliCanary = (): DeviceAccountSource => {
  throw new Error("the CLI credential source was constructed on a desktop host")
}

const wire = (): DesktopSyncEngineWire & { readonly lifetime: AbortController } => {
  const lifetime = new AbortController()
  return {
    lifetime,
    signal: lifetime.signal,
    close: () => lifetime.abort(),
    onEvent: () => () => {},
    request: async () => {
      throw new Error("unused")
    },
  }
}

function statusThroughSelection(selection: MemorySyncSelection, openAccount?: () => Promise<never>) {
  const handlers = new Map<string, Parameters<SyncRpcRegistration["handle"]>[1]>()
  const codes: unknown[] = []
  wireSyncRpc({
    rpc: { handle: (name, handler) => handlers.set(name, handler) },
    source: accountSourceFromSelection({
      selection: async () => selection,
      cli: cliCanary,
      ...(openAccount === undefined ? {} : { openAccount }),
    }),
    memoryRoot: "",
    pinDir: "",
    signal: new AbortController().signal,
    syncStatus: async () => undefined,
    logger: { error() {} },
    warn: (_message, fields) => codes.push(fields.code),
  })
  const status = handlers.get("omo.memory.sync.status")
  if (status === undefined) throw new Error("Sync status was not registered")
  const { context } = owner("desktop")
  return { status: () => status({}, context), codes }
}

describe("sync status through the selected desktop source (#14472)", () => {
  test("#given an engine whose desktop channel already ended (a reused host) #when status is read #then it names private_channel_unavailable, never no_account", async () => {
    const channel = wire()
    channel.lifetime.abort()
    const probe = statusThroughSelection({ kind: "desktop", channel })

    expect(await probe.status()).toMatchObject({ kind: "unavailable", code: "private_channel_unavailable" })
    expect(probe.codes).not.toContain("no_account")
    expect(probe.codes).not.toContain("legacy_source")
  })

  test("#given a live channel whose main has no account #when status is read #then it still reads signed out, without building the CLI source", async () => {
    const probe = statusThroughSelection({ kind: "desktop", channel: wire() }, async () => {
      throw new DesktopSyncRefused()
    })

    expect(await probe.status()).toMatchObject({ kind: "unavailable", code: "no_account" })
  })
})
