import { expect, test } from "bun:test"

import { readMemoryRpcSync } from "./memory-rpc-sync"

const AT = Date.parse("2026-11-17T10:00:00.000Z")

test("#given an engine that caught up after an offline gap #when the desktop snapshot is read #then appliedWhileOffline carries the count", async () => {
  expect(await readMemoryRpcSync(async () => ({ kind: "synced", at: AT, updatedWhileOffline: 3 }), "/repo")).toEqual({
    state: "synced",
    lastSyncedAtISO: "2026-11-17T10:00:00.000Z",
    appliedWhileOffline: 3,
  })
})

test("#given an offline gap that brought nothing new #when the desktop snapshot is read #then appliedWhileOffline is zero", async () => {
  expect(await readMemoryRpcSync(async () => ({ kind: "synced", at: AT, updatedWhileOffline: 0 }), "/repo")).toEqual({
    state: "synced",
    lastSyncedAtISO: "2026-11-17T10:00:00.000Z",
    appliedWhileOffline: 0,
  })
})

test("#given files kept back by a name another device cannot hold #when the desktop snapshot is read #then it is failing with an unknown failure naming them, never synced, plus the additive keptBack (#15912)", async () => {
  const files = [
    { path: "CON.md", rule: "reserved-device-name" },
    { path: "colon:name.md", rule: "reserved-character" },
  ] as const
  const snapshot = await readMemoryRpcSync(
    async () => ({ kind: "kept_back", files, since: AT - 60_000, at: AT }),
    "/repo",
  )
  expect(snapshot).toMatchObject({
    state: "failing",
    lastSyncedAtISO: "2026-11-17T10:00:00.000Z",
    failure: { kind: "unknown", sinceISO: "2026-11-17T09:59:00.000Z", attempts: 1 },
    keptBack: {
      files: files.map(({ path, rule }) => ({ path, rule, reason: expect.any(String) })),
      sinceISO: "2026-11-17T09:59:00.000Z",
    },
  })
  for (const { path } of files) expect(snapshot?.failure?.reason).toContain(path)
  expect(snapshot?.keptBack?.reason).toBe(snapshot?.failure?.reason)
  expect("held" in (snapshot ?? {})).toBe(false)
})

test("#given files kept back while a too-large file is also held #when the desktop snapshot is read #then the hold rides along beside the kept-back failure", async () => {
  const held = {
    since: AT,
    attempts: 1,
    failure: { kind: "oversized_item", keys: ["big.md"], stuck: [], limitBytes: 8, reason: "r", action: "a" },
  } as const
  const snapshot = await readMemoryRpcSync(
    async () => ({
      kind: "kept_back",
      files: [{ path: "a:b.md", rule: "reserved-character" }],
      since: AT,
      at: null,
      held,
    }),
    "/repo",
  )
  expect(snapshot).toMatchObject({
    state: "failing",
    failure: { kind: "unknown" },
    held: { keys: ["big.md"] },
    keptBack: { files: [{ path: "a:b.md", rule: "reserved-character" }] },
  })
  expect("lastSyncedAtISO" in (snapshot ?? {})).toBe(false)
})

test("#given no offline gap #when the desktop snapshot is read #then the snapshot has no appliedWhileOffline field", async () => {
  expect(await readMemoryRpcSync(async () => ({ kind: "synced", at: AT }), "/repo")).toEqual({
    state: "synced",
    lastSyncedAtISO: "2026-11-17T10:00:00.000Z",
  })
})
