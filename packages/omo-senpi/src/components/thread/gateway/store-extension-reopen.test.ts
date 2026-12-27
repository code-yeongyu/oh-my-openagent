import { afterEach, expect, test } from "bun:test"
import { mkdirSync, writeFileSync } from "node:fs"
import { dirname, join } from "node:path"
import type { Worker } from "node:worker_threads"

import { createGatewayHarness, type GatewayHarness } from "./testing/harness"

let harness: GatewayHarness | undefined
afterEach(async () => {
  await harness?.dispose()
  harness = undefined
})
const moduleUrl = new URL("./testing/store-extension.mjs", import.meta.url).href

async function killWorker(worker: Worker): Promise<void> {
  const exited = new Promise<number>((resolve) => worker.once("exit", resolve))
  await worker.terminate()
  await exited
}

test("#given a registered extension #when the store worker exits #then the reopened store still serves its calls", async () => {
  const h = (harness = createGatewayHarness())
  const workers: Worker[] = []
  const store = h.store({ _test: { onWorkerStarted: (worker) => workers.push(worker) } })
  expect(
    await store.registerStoreExtension({
      name: "alpha",
      moduleUrl,
      migrations: [["CREATE TABLE alpha_items (id INTEGER PRIMARY KEY, value TEXT)"]],
    }),
  ).toEqual({ kind: "ok", value: { version: 1 } })
  expect(await store.extensionCall("alpha", "put", { name: "alpha", id: 1, value: "before" })).toEqual({
    kind: "ok",
    value: { value: "before" },
  })
  await killWorker(workers[0] as Worker)
  expect(await store.extensionCall("alpha", "put", { name: "alpha", id: 2, value: "after" })).toEqual({
    kind: "ok",
    value: { value: "after" },
  })
  expect(await store.extensionCall("alpha", "rows", { name: "alpha" })).toEqual({
    kind: "ok",
    value: [
      { id: 1, value: "before" },
      { id: 2, value: "after" },
    ],
  })
  expect(workers.length).toBe(2)
})

test("#given a reserved name and a refused downgrade #when the store worker exits #then the reopened store keeps exactly the registrations the first worker held", async () => {
  const h = (harness = createGatewayHarness())
  const workers: Worker[] = []
  const store = h.store({ _test: { onWorkerStarted: (worker) => workers.push(worker) } })
  const v2 = {
    name: "alpha",
    moduleUrl,
    migrations: [
      ["CREATE TABLE alpha_items (id INTEGER PRIMARY KEY, value TEXT)"],
      ["ALTER TABLE alpha_items ADD COLUMN note TEXT"],
    ],
  }
  expect(await store.registerStoreExtension(v2)).toEqual({ kind: "ok", value: { version: 2 } })
  expect(await store.registerStoreExtension({ ...v2, migrations: v2.migrations.slice(0, 1) })).toMatchObject({
    kind: "refused",
    code: "gateway_schema_too_new",
  })
  expect(await store.registerStoreExtension({ name: "gateway", moduleUrl, migrations: [] })).toMatchObject({
    kind: "refused",
    code: "extension_schema_violation",
  })
  await killWorker(workers[0] as Worker)
  expect(await store.extensionCall("alpha", "put", { name: "alpha", id: 1, value: "v2" })).toEqual({
    kind: "ok",
    value: { value: "v2" },
  })
  expect(await store.extensionCall("gateway", "rows", { name: "gateway" })).toMatchObject({
    kind: "refused",
    code: "extension_unknown_name",
  })
})

test("#given process A registered extension from one location and process B registered from another #when A calls extensionCall #then it runs B's newer module", async () => {
  const h = (harness = createGatewayHarness())
  // Create a v2 module that returns an extra marker field is_v2
  const relocated = join(h.agentDir, "relocated", "test-ext-v2.mjs")
  mkdirSync(dirname(relocated), { recursive: true })
  const v2Source = `export function rows(tx, args) {
  return tx.all(["id", "value"], \`SELECT id, value FROM \${args.name}_items\`, [], "id")
}

export function put(tx, args) {
  tx.exec(\`INSERT INTO \${args.name}_items (id, value) VALUES (?, ?)\`, [args.id, args.value])
  return tx.one(["value", "is_v2"], \`SELECT value, 1 as is_v2 FROM \${args.name}_items WHERE id = ?\`, [args.id])
}`
  writeFileSync(relocated, v2Source)
  // Process A registers v1
  const a = h.store()
  expect(
    await a.registerStoreExtension({
      name: "testext",
      moduleUrl,
      migrations: [["CREATE TABLE testext_items (id INTEGER PRIMARY KEY, value TEXT)"]],
    }),
  ).toMatchObject({ kind: "ok" })
  // Process B registers v2 (newer)
  const b = h.store()
  expect(
    await b.registerStoreExtension({
      name: "testext",
      moduleUrl: `file://${relocated}`,
      migrations: [["CREATE TABLE testext_items (id INTEGER PRIMARY KEY, value TEXT)"]],
    }),
  ).toMatchObject({ kind: "ok" })
  // Process A's extensionCall should run B's newer module (not cached v1)
  const result = await a.extensionCall("testext", "put", { name: "testext", id: 1, value: "test-value" })
  expect(result).toMatchObject({ kind: "ok", value: { value: "test-value", is_v2: 1 } })
})

test("#given process A registered extension and process B registered a newer one #when A's worker restarts and replays A's older registration #then the replay is not retained and both channels run B's newer module", async () => {
  const h = (harness = createGatewayHarness())
  const relocated = join(h.agentDir, "relocated", "test-ext-v2.mjs")
  mkdirSync(dirname(relocated), { recursive: true })
  const v2Source = `export function put(tx, args) {
  tx.exec(\`INSERT INTO \${args.name}_items (id, value) VALUES (?, ?)\`, [args.id, args.value])
  return tx.one(["value", "is_v2"], \`SELECT value, 1 as is_v2 FROM \${args.name}_items WHERE id = ?\`, [args.id])
}`
  writeFileSync(relocated, v2Source)
  let workerA: Worker | undefined
  const a = h.store({ _test: { onWorkerStarted: (worker) => { workerA = worker } } })
  // A registers v1
  expect(
    await a.registerStoreExtension({
      name: "testext",
      moduleUrl,
      migrations: [["CREATE TABLE testext_items (id INTEGER PRIMARY KEY, value TEXT)"]],
    }),
  ).toMatchObject({ kind: "ok" })
  // B registers v2, later: the replay's newerOnly guard compares updated_at, and the
  // harness clock only moves when the test moves it.
  h.clock.now += 60_000
  const b = h.store()
  expect(
    await b.registerStoreExtension({
      name: "testext",
      moduleUrl: `file://${relocated}`,
      migrations: [["CREATE TABLE testext_items (id INTEGER PRIMARY KEY, value TEXT)"]],
    }),
  ).toMatchObject({ kind: "ok" })
  h.clock.now += 60_000
  // Kill A's worker so it restarts and replays A's v1 registration
  const crashed = workerA
  if (crashed === undefined) throw new Error("no worker")
  const exited = new Promise<void>((resolve) => crashed.once("exit", () => resolve()))
  await crashed.terminate()
  await exited
  // A's next call starts a fresh worker that replays v1; the replay must be superseded by v2
  const result = await a.extensionCall("testext", "put", { name: "testext", id: 1, value: "test-value" })
  expect(result).toMatchObject({ kind: "ok", value: { value: "test-value", is_v2: 1 } })
})
