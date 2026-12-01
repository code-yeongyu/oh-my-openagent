import { afterEach, expect, test } from "bun:test"
import { mkdirSync, mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { dirname, join } from "node:path"

import type { Timers } from "@oh-my-opencode/device-service-core/device-service"

import { createGatewayStore, type GatewayStore } from "../../thread/gateway/store"
import { gatewayDatabasePath } from "../../thread/gateway/paths"
import type { StoreExtensionRegistration } from "../../thread/gateway/store-extensions"
import type { OmoSdk, OmoSdkOptions } from "../options"
import { testOmoSdk } from "../sdk-root.test-support"

// T1e (#14953): a root built for a session principal reaches its own store extension operations, as the caller the engine
// resolved (S0 4.1, "A store extension's session-callable operation"). The store is the real gateway store over the
// fixture extension the store's own session-channel tests use; only the root and the principal are under test here.

const SESSION = "01-session"
const moduleUrl = new URL("../../thread/gateway/testing/session-callable-extension.mjs", import.meta.url).href
const parameters = {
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
const built: Built[] = []
afterEach(async () => {
  for (const { sdk, agentDir } of built.splice(0)) {
    try {
      await sdk.dispose()
    } finally {
      rmSync(agentDir, { recursive: true, force: true })
    }
  }
})

function manualClock(): Timers & { readonly advance: (ms: number) => void } {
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

async function sessionRoot(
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

async function deleted(store: GatewayStore, sql: string, params: readonly string[] = []): Promise<number> {
  const counted = await store.extensionCall<number>("gw", "sql", { sql, params })
  if (counted.kind !== "ok") throw new Error(`${sql}: ${counted.code}`)
  return counted.value
}
const opens = (store: GatewayStore) => deleted(store, "DELETE FROM gw_opens")

async function within<T>(promise: Promise<T>, ms: number, what: string): Promise<T> {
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

const errorOf = (answer: unknown) => (answer as { readonly error: Record<string, unknown> }).error

test("#given a fixture extension declaring two tools and an internal op #when the session root lists its session ops #then each tool is listed with its session tool name, description and the schema sessionCall validates", async () => {
  const { sdk } = await sessionRoot()
  expect(await sdk.threads.extensions.sessionOps({})).toEqual({
    kind: "ok",
    value: {
      extensions: [
        {
          name: "gw",
          ops: [
            { op: "openThread", tool: "ext_gw_open", description: "Open a chat thread for a session.", parameters },
            {
              op: "failAfterWrite",
              tool: "ext_gw_fail",
              description: "Write, then fail.",
              parameters: { type: "object", additionalProperties: false, properties: {} },
            },
          ],
        },
      ],
    },
  })
})

test("#given no gateway store file #when the session root lists its session ops #then the list is empty and no store is created", async () => {
  const agentDir = mkdtempSync(join(tmpdir(), "omo-sdk-session-ops-"))
  const sdk = testOmoSdk({
    env: { HOME: agentDir },
    cwd: agentDir,
    agentDir,
    principal: { kind: "session", session_id: SESSION },
  })
  built.push({ sdk, store: undefined as never, agentDir })
  expect(await sdk.threads.extensions.sessionOps({})).toEqual({ kind: "ok", value: { extensions: [] } })
  expect(await Bun.file(gatewayDatabasePath(agentDir)).exists()).toBe(false)
})

test("#given a session root #when it calls a declared op #then the op runs once, stamped with the root's own session as the caller", async () => {
  const { sdk, store } = await sessionRoot()
  const answer = await sdk.threads.extensions.sessionCall({
    name: "gw",
    op: "openThread",
    args: { target_session_durable_id: "child", title: "standup" },
  })
  expect(answer).toMatchObject({
    kind: "ok",
    value: {
      opened: true,
      received: { target_session_durable_id: "child", title: "standup", caller_session_durable_id: SESSION },
    },
  })
  expect(await opens(store)).toBe(1)
})

test("#given the session created the op's target #when it calls the op #then the store also stamps caller_created_target", async () => {
  const { sdk, store } = await sessionRoot()
  await store.recordThreadCreation({ creator_durable_id: SESSION, created_durable_id: "child" })
  const answer = await sdk.threads.extensions.sessionCall({
    name: "gw",
    op: "openThread",
    args: { target_session_durable_id: "child" },
  })
  expect(answer).toMatchObject({ kind: "ok", value: { received: { caller_created_target: true } } })
})

test("#given args that name a caller #when the session root calls the op #then it is refused invalid_arguments and the op never runs (S0: never a caller named in its arguments)", async () => {
  const { sdk, store } = await sessionRoot()
  for (const forged of [{ caller_session_durable_id: "lead" }, { caller_created_target: true }]) {
    const answer = await sdk.threads.extensions.sessionCall({
      name: "gw",
      op: "openThread",
      args: { target_session_durable_id: "child", ...forged },
    })
    expect(answer).toMatchObject({
      kind: "error",
      error: { code: "invalid_arguments", details: { code: "invalid_arguments" } },
    })
  }
  expect(await opens(store)).toBe(0)
})

test("#given args that fail the declared schema #when the session root calls the op #then it is refused invalid_arguments naming the path and the op never runs", async () => {
  const { sdk, store } = await sessionRoot()
  const missing = await sdk.threads.extensions.sessionCall({ name: "gw", op: "openThread", args: { title: "x" } })
  expect(missing).toMatchObject({ kind: "error", error: { code: "invalid_arguments" } })
  const extra = await sdk.threads.extensions.sessionCall({
    name: "gw",
    op: "openThread",
    args: { target_session_durable_id: "child", unexpected: 1 },
  })
  expect(extra).toMatchObject({ kind: "error", error: { code: "invalid_arguments" } })
  expect(String(errorOf(extra)["message"])).toContain("unexpected")
  expect(await opens(store)).toBe(0)
})

test("#given an op the extension does not declare, or an extension that is not registered #when the session root calls it #then it is not_found with the store's code", async () => {
  const { sdk } = await sessionRoot()
  expect(await sdk.threads.extensions.sessionCall({ name: "gw", op: "completeThreadOpen", args: {} })).toMatchObject({
    kind: "error",
    error: { code: "not_found", details: { code: "extension_unknown_op" } },
  })
  expect(await sdk.threads.extensions.sessionCall({ name: "nope", op: "openThread", args: {} })).toMatchObject({
    kind: "error",
    error: { code: "not_found", details: { code: "extension_unknown_name" } },
  })
})

test("#given an op that fails after writing #when the session root calls it #then it answers internal_error with fixed text, the store's code kept and nothing the op threw (B8)", async () => {
  const { sdk, store } = await sessionRoot()
  const answer = await sdk.threads.extensions.sessionCall({ name: "gw", op: "failAfterWrite", args: {} })
  expect(answer).toMatchObject({
    kind: "error",
    error: { code: "internal_error", details: { code: "extension_operation_failed" } },
  })
  expect(JSON.stringify(answer)).not.toContain("fixture rollback")
  expect(await opens(store)).toBe(0)
})

test("#given an op whose result carries await_request_id and whose request already completed #when the session root calls it #then the answer is the declared await's final status, read as the same caller", async () => {
  const { sdk, store } = await sessionRoot()
  const id = `tor_${"b".repeat(32)}`
  expect(await store.extensionCall("gw", "completeThreadOpen", { await_request_id: id })).toMatchObject({ kind: "ok" })
  const answer = await sdk.threads.extensions.sessionCall({
    name: "gw",
    op: "openThread",
    args: { target_session_durable_id: "child", await: true, await_request_id: id },
  })
  expect(answer).toEqual({ kind: "ok", value: { status: "opened", await_request_id: id, caller: SESSION } })
})

test("#given a signal already aborted #when the session root calls an op #then it answers cancelled and the op never runs", async () => {
  const { sdk, store } = await sessionRoot()
  const answer = await sdk.threads.extensions.sessionCall(
    { name: "gw", op: "openThread", args: { target_session_durable_id: "child" } },
    { signal: AbortSignal.abort() },
  )
  expect(answer).toMatchObject({ kind: "error", error: { code: "cancelled" } })
  expect(await opens(store)).toBe(0)
})

test("#given an op that committed and an await still pending #when deadline_ms passes during the await #then the answer is the store's own await_unresolved, never a stop, and the request is not expired", async () => {
  const clock = manualClock()
  let armed: (() => void) | undefined
  const armedOnce = new Promise<void>((resolve) => {
    armed = resolve
  })
  const { sdk, store, agentDir } = await sessionRoot({ timers: clock, onAwaitArmed: () => armed?.() })
  mkdirSync(join(dirname(gatewayDatabasePath(agentDir)), "thread-open"), { recursive: true })
  const id = `tor_${"c".repeat(32)}`
  const answering = sdk.threads.extensions.sessionCall(
    { name: "gw", op: "openThread", args: { target_session_durable_id: "child", await: true, await_request_id: id } },
    { deadline_ms: 5_000 },
  )
  await within(armedOnce, 10_000, "the await to arm")
  clock.advance(5_000)
  expect(await answering).toMatchObject({
    kind: "error",
    error: { code: "internal_error", details: { code: "await_unresolved" } },
  })
  expect(await opens(store)).toBe(1)
  // Expiring would have written 'refused'; the caller only stopped waiting, so no request row was expired.
  expect(await deleted(store, "DELETE FROM gw_requests WHERE id = ? AND status = 'refused'", [id])).toBe(0)
})

// The LEAD's security condition for T1e (#16072 review): the session channel is open to a session root only, its caller is
// the root's own session and never an input, and only an op the extension declares session-callable runs.
test("#given a root built for a script, a person, a connector or the service #when it calls sessionCall or sessionOps #then it is refused and no op runs", async () => {
  const principals: readonly OmoSdkOptions["principal"][] = [
    { kind: "script", uid: 1000 },
    { kind: "person", uid: 1000 },
    { kind: "connector", binding: "binding-1" },
    { kind: "service" },
  ]
  for (const principal of principals) {
    const { sdk, store } = await sessionRoot({ principal })
    const called = await sdk.threads.extensions.sessionCall({
      name: "gw",
      op: "openThread",
      args: { target_session_durable_id: "child" },
    })
    expect(called).toMatchObject({ kind: "error", error: { code: "caller_context_missing" } })
    expect(await sdk.threads.extensions.sessionOps({})).toMatchObject({
      kind: "error",
      error: { code: "caller_context_missing" },
    })
    expect(await opens(store)).toBe(0)
  }
})

test("#given a caller id in the call's own input, beside name, op and args #when the session root calls the op #then it is refused invalid_arguments and the op never runs", async () => {
  const { sdk, store } = await sessionRoot()
  for (const forged of [
    { callerDurableId: "lead" },
    { caller: { kind: "session", id: "lead" } },
    { session_id: "lead" },
  ]) {
    const answer = await sdk.threads.extensions.sessionCall({
      name: "gw",
      op: "openThread",
      args: { target_session_durable_id: "child" },
      ...forged,
    } as never)
    expect(answer).toMatchObject({ kind: "error", error: { code: "invalid_arguments" } })
  }
  expect(await opens(store)).toBe(0)
})

test("#given an op the extension declares but marks internal #when the session root calls it #then it is refused and the op never runs", async () => {
  const { sdk, store } = await sessionRoot()
  const answer = await sdk.threads.extensions.sessionCall({
    name: "gw",
    op: "workItemStatus",
    args: { work_item_id: "w-1", status: "done" },
  })
  expect(answer).toMatchObject({
    kind: "error",
    error: { code: "not_found", details: { code: "extension_unknown_op" } },
  })
  expect(await deleted(store, "DELETE FROM gw_items")).toBe(0)
})
