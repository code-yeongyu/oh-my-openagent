import { afterEach, expect, test } from "bun:test"

import { createGatewayHarness, type GatewayHarness } from "./gateway/testing/harness"
import { renderDeliveryText } from "./gateway/provenance"
import {
  forwardReceivedNotice,
  originateSubsessionNotice,
  type NoticeSend,
  type SubsessionNoticeDeps,
} from "./subsession-notice"

// #15221 row 25 (slice C), hop by hop: a device walks the openers its own store knows, sends one notice per opener with
// the key `subsession-notice:<delivery_id>`, and stops at the first opener held on another device, whose device
// continues when the notice arrives there. A session that already saw a delivery's notice never passes it on again.

const harnesses: GatewayHarness[] = []
afterEach(async () => {
  await Promise.all(harnesses.splice(0).map((harness) => harness.dispose()))
})

function device(id: string) {
  const h = createGatewayHarness()
  harnesses.push(h)
  const store = h.store()
  const sent: Parameters<NoticeSend>[0][] = []
  const deps: SubsessionNoticeDeps = {
    store,
    thisDevice: async () => id,
    send: async (notice) => {
      sent.push(notice)
    },
  }
  return { store, sent, deps }
}

const OUTSIDE = { delivery_id: "dlv-1", child: "child", destination: "chat:C123" }

test("#given root, lead and child on this device #when child makes an outside send #then lead and root each get one English notice keyed by the delivery id", async () => {
  const { store, sent, deps } = device("dev-a")
  await store.recordThreadCreation({ creator_durable_id: "root", created_durable_id: "lead", creator_device: "dev-a" })
  await store.recordThreadCreation({ creator_durable_id: "lead", created_durable_id: "child", creator_device: "dev-a" })
  await originateSubsessionNotice(deps, OUTSIDE)
  expect(
    sent.map((notice) => [notice.from, notice.target, notice.device, notice.idempotency_key, notice.notice]),
  ).toEqual([
    ["child", "lead", "dev-a", "subsession-notice:dlv-1", "dlv-1"],
    ["child", "root", "dev-a", "subsession-notice:dlv-1", "dlv-1"],
  ])
  expect(sent[0]?.text).toBe(sent[1]?.text)
  for (const value of ["child", "chat:C123", "dlv-1"]) expect(sent[0]?.text).toContain(value)
})

test("#given an opener held on another device #when the walk reaches it #then it gets the notice and this device walks no further", async () => {
  const { store, sent, deps } = device("dev-a")
  await store.recordThreadCreation({ creator_durable_id: "root", created_durable_id: "lead", creator_device: "dev-b" })
  await store.recordThreadCreation({ creator_durable_id: "lead", created_durable_id: "child", creator_device: "dev-b" })
  await originateSubsessionNotice(deps, OUTSIDE)
  expect(sent.map((notice) => [notice.target, notice.device])).toEqual([["lead", "dev-b"]])
})

test("#given two devices #when the notice arrives on the opener's device #then that device continues to the root with the same key, text and delivery id", async () => {
  const a = device("dev-a")
  await a.store.recordThreadCreation({ creator_durable_id: "lead", created_durable_id: "child", creator_device: "dev-b" })
  await originateSubsessionNotice(a.deps, OUTSIDE)
  const arriving = a.sent[0]
  if (arriving === undefined) throw new Error("no notice left device a")
  const b = device("dev-b")
  await b.store.recordThreadCreation({ creator_durable_id: "root", created_durable_id: "lead", creator_device: "dev-b" })
  const text = renderDeliveryText({
    delivery_id: "row-on-b",
    body: arriving.text,
    mode_requested: "auto",
    mode_effective: "follow_up",
    envelope: {
      provenance: { workspace: "w", project: "p" },
      origin: { session: "child" },
      actor: "child",
      via: ["child"],
      root_id: "r",
      hop: 1,
      delivery_id: "row-on-b",
      notice: arriving.notice,
    },
  })
  await forwardReceivedNotice(b.deps, { receiver: "lead", text, body: arriving.text })
  expect(b.sent.map((notice) => [notice.target, notice.idempotency_key, notice.notice, notice.text])).toEqual([
    ["root", "subsession-notice:dlv-1", "dlv-1", arriving.text],
  ])
})

test("#given a received notice #when the same delivery's notice arrives at the session again #then nothing is passed on the second time", async () => {
  const { store, sent, deps } = device("dev-a")
  await store.recordThreadCreation({ creator_durable_id: "root", created_durable_id: "lead", creator_device: "dev-b" })
  const text = renderDeliveryText({
    delivery_id: "row",
    body: "Sub-session notice: thread child sent delivery dlv-1 to chat:C123.",
    mode_requested: "auto",
    mode_effective: "follow_up",
    envelope: {
      provenance: { workspace: "w", project: "p" },
      origin: { session: "child" },
      actor: "child",
      via: ["child"],
      root_id: "r",
      hop: 1,
      delivery_id: "row",
      notice: "dlv-1",
    },
  })
  const received = { receiver: "lead", text, body: "Sub-session notice: thread child sent delivery dlv-1 to chat:C123." }
  await forwardReceivedNotice(deps, received)
  await forwardReceivedNotice(deps, received)
  expect(sent.map((notice) => notice.target)).toEqual(["root"])
})

test("#given openers that form a cycle on this device #when a notice starts in it #then each session gets it at most once and the walk ends", async () => {
  const { store, sent, deps } = device("dev-a")
  await store.recordThreadCreation({ creator_durable_id: "b", created_durable_id: "a", creator_device: "dev-a" })
  await store.recordThreadCreation({ creator_durable_id: "a", created_durable_id: "b", creator_device: "dev-a" })
  await store.recordThreadCreation({ creator_durable_id: "a", created_durable_id: "child", creator_device: "dev-a" })
  await originateSubsessionNotice(deps, OUTSIDE)
  expect(sent.map((notice) => notice.target)).toEqual(["a", "b"])
})

test("#given an ordinary delivery or a thread with no opener #when handled #then nothing is sent", async () => {
  const { sent, deps } = device("dev-a")
  await forwardReceivedNotice(deps, { receiver: "lead", text: "From w / p [OMO_GATEWAY v=1 hop=1]\nx\n\"hi\"", body: "hi" })
  await originateSubsessionNotice(deps, { ...OUTSIDE, child: "orphan" })
  expect(sent).toEqual([])
})
