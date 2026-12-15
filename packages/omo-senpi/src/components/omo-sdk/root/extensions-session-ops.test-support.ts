import { afterEach, expect } from "bun:test"
import { mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"

import type { Timers } from "@oh-my-opencode/device-service-core/device-service"

import { createGatewayStore, type GatewayStore } from "../../thread/gateway/store"
import type { StoreExtensionRegistration } from "../../thread/gateway/store-extensions"
import type { OmoSdk, OmoSdkOptions } from "../options"
import { testOmoSdk } from "../sdk-root.test-support"

// T1e (#14953): a root built for a session principal reaches its own store extension operations, as the caller the engine
// resolved (S0 4.1, "A store extension's session-callable operation"). The store is the real gateway store over the
// fixture extension the store's own session-channel tests use; only the root and the principal are under test here.

export const SESSION = "01-session"
const moduleUrl = new URL("../../thread/gateway/testing/session-callable-extension.mjs", import.meta.url).href
export const parameters = {
  type: "object",
  additionalProperties: false,
  required: ["target_session_durable_id"],
  properties: {
    target_session_durable_id: { type: "string", minLength: 1 },
    title: { type: "string" },
    await: { type: "boolean" },
    await_request_id: { type: "string" },
  },
}
const registration: StoreExtensionRegistration = {
  name: "gw",
  moduleUrl,
  migrations: [
    [
      "CREATE TABLE gw_opens (id INTEGER PRIMARY KEY, args TEXT NOT NULL)",
      "CREATE TABLE gw_requests (id TEXT PRIMARY KEY, status TEXT NOT NULL)",
      "CREATE TABLE gw_items (item_id TEXT PRIMARY KEY, status TEXT NOT NULL)",
    ],
  ],
  wakeDir: "thread-open",
  sessionCallable: [
    {
      op: "openThread",
      toolName: "open",
      description: "Open a chat thread for a session.",
      parameters,
      targetArg: "target_session_durable_id",
      await: { statusOp: "threadOpenStatus", expireOp: "expireThreadOpen", timeoutMs: 60_000 },
      wake: "requests.marker",
    },
    {
      op: "failAfterWrite",
      toolName: "fail",
      description: "Write, then fail.",
      parameters: { type: "object", additionalProperties: false, properties: {} },
    },
    {
      op: "workItemStatus",
      internal: true,
      parameters: {
        type: "object",
        additionalProperties: false,
        properties: { work_item_id: { type: "string" }, status: { type: "string" } },
      },
    },
  ],
}

type Built = { readonly sdk: OmoSdk; readonly store: GatewayStore; readonly agentDir: string }
export const built: Built[] = []
afterEach(async () => {
  for (const { sdk, agentDir } of built.splice(0)) {
    try {
      await sdk.dispose()
    } finally {
      rmSync(agentDir, { recursive: true, force: true })
    }
  }
})

export function manualClock(): Timers & { readonly advance: (ms: number) => void } {
  let now = 0
  const pending: { at: number; fn: () => void }[] = []
  return {
    now: () => now,
    after: (ms, fn) => {
      const entry = { at: now + ms, fn }
      pending.push(entry)
      return () => pending.splice(pending.indexOf(entry), 1)
    },
    advance: (ms) => {
      now += ms
      for (const entry of pending.filter((candidate) => candidate.at <= now)) {
        pending.splice(pending.indexOf(entry), 1)
        entry.fn()
      }
    },
  }
}

export async function sessionRoot(
  options: {
    readonly principal?: OmoSdkOptions["principal"]
    readonly timers?: Timers
    readonly onAwaitArmed?: () => void
  } = {},
): Promise<Built> {
  const agentDir = mkdtempSync(join(tmpdir(), "omo-sdk-session-ops-"))
  const store = createGatewayStore({
    agentDir,
    ...(options.onAwaitArmed === undefined ? {} : { _test: { onAwaitArmed: options.onAwaitArmed } }),
  })
  const sdk = testOmoSdk({
    env: { HOME: agentDir },
    cwd: agentDir,
    agentDir,
    principal: options.principal ?? { kind: "session", session_id: SESSION },
    ports: { store, ...(options.timers === undefined ? {} : { remoteTimers: options.timers }) },
  })
  const entry = { sdk, store, agentDir }
  built.push(entry)
  expect(await store.registerStoreExtension(registration)).toMatchObject({ kind: "ok" })
  return entry
}

export async function deleted(store: GatewayStore, sql: string, params: readonly string[] = []): Promise<number> {
  const counted = await store.extensionCall<number>("gw", "sql", { sql, params })
  if (counted.kind !== "ok") throw new Error(`${sql}: ${counted.code}`)
  return counted.value
}
export const opens = (store: GatewayStore) => deleted(store, "DELETE FROM gw_opens")

export async function within<T>(promise: Promise<T>, ms: number, what: string): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined
  try {
    return await Promise.race([
      promise,
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(new Error(`waited ${ms} ms for ${what}, it never happened`)), ms)
      }),
    ])
  } finally {
    clearTimeout(timer)
  }
}

export const errorOf = (answer: unknown) => (answer as { readonly error: Record<string, unknown> }).error
