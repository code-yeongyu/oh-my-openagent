import { afterEach, expect, test } from "bun:test"

import type { StoreExtensionRegistration } from "./store-extensions"
import { createGatewayHarness, type GatewayHarness } from "./testing/harness"

// #15221 row 25 (slice C): an extension marks the session op that delivers outside the account `outbound: true`; the
// calling session's openers are told of each such send. Only `true` is accepted, and an internal op, which gets no tool,
// cannot declare it. An op not declared outbound reports its own sends, and the product tells nobody.

let harness: GatewayHarness | undefined
afterEach(async () => {
  await harness?.dispose()
  harness = undefined
})

const parameters = {
  type: "object",
  additionalProperties: false,
  required: ["delivery_id", "channel"],
  properties: { delivery_id: { type: "string", minLength: 1 }, channel: { type: "string", minLength: 1 } },
}

const registration = (sessionCallable: StoreExtensionRegistration["sessionCallable"]): StoreExtensionRegistration => ({
  name: "ob",
  moduleUrl: new URL("./testing/outbound-extension.mjs", import.meta.url).href,
  migrations: [["CREATE TABLE ob_posts (id INTEGER PRIMARY KEY, delivery_id TEXT NOT NULL, channel TEXT NOT NULL)"]],
  sessionCallable,
})

test("#given an op declared outbound and one that is not #when the store lists the session tools #then only the first carries outbound", async () => {
  const h = (harness = createGatewayHarness())
  const store = h.store()
  expect(
    await store.registerStoreExtension(
      registration([
        { op: "postMessage", toolName: "post", description: "Post to a chat.", parameters, outbound: true },
        { op: "logOnly", toolName: "log", description: "Post and report it yourself.", parameters },
      ]),
    ),
  ).toMatchObject({ kind: "ok" })
  const ops = await store.sessionCallableOps()
  expect(ops.map((op) => [op.registeredName, op.outbound])).toEqual([
    ["ext_ob_post", true],
    ["ext_ob_log", undefined],
  ])
})

test.each([
  ["a non-true outbound", { op: "postMessage", toolName: "post", description: "Post.", parameters, outbound: "yes" }],
  ["an internal op declaring outbound", { op: "postMessage", internal: true, parameters, outbound: true }],
])("#given %s #when it registers #then the registration is refused and declares nothing", async (_label, entry) => {
  const h = (harness = createGatewayHarness())
  const store = h.store()
  const result = await store.registerStoreExtension(registration([entry as never]))
  expect(result).toMatchObject({ kind: "refused" })
  expect(JSON.stringify(result)).toContain("outbound")
  expect(await store.sessionCallableOps()).toEqual([])
})
