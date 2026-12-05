import { afterEach, expect, test } from "bun:test"
import type { PhraseGate } from "@oh-my-opencode/memory-core/sync-engine"
import { disposeSyncRpcFixtures, owner, setup } from "./sync-rpc-test-support"

afterEach(disposeSyncRpcFixtures)

const gate = (enabled: boolean, floor: PhraseGate["serviceFloor"] = async () => "on"): PhraseGate => ({
  enabled,
  ...(floor === undefined ? {} : { serviceFloor: floor }),
  refused: () => undefined,
})

test("#given the service floor for the signed-in account #when features is asked #then phrase-genesis is listed only while the service answers on (#14432)", async () => {
  const without = ["enable-method", "acknowledge", "disable"]
  const seen: unknown[] = []
  const on = await setup({
    phraseGate: gate(true, async (chain) => {
      seen.push(chain)
      return "on"
    }),
  })
  expect(await on.call("features", owner("a").context)).toEqual({
    features: ["enable-method", "phrase-genesis", "acknowledge", "disable"],
  })
  expect(seen.length).toBe(1)
  for (const floor of [
    async () => "off" as const,
    async () => "unknown" as const,
    async () => {
      throw new Error("unreachable")
    },
  ]) {
    const f = await setup({ phraseGate: gate(true, floor) })
    expect(await f.call("features", owner("a").context)).toEqual({ features: without })
  }
  expect(await (await setup({ phraseGate: gate(false) })).call("features", owner("a").context)).toEqual({
    features: without,
  })
  expect(await (await setup()).call("features", owner("a").context)).toEqual({ features: without })
})

test("#given a floor read that never answers #when features is asked #then it answers within the floor timeout without phrase-genesis (review L1)", async () => {
  const hung: PhraseGate = {
    enabled: true,
    serviceFloor: () => new Promise(() => {}),
    floorTimeoutMs: 5,
    refused: () => undefined,
  }
  const f = await setup({ phraseGate: hung })
  expect(await f.call("features", owner("a").context)).toEqual({
    features: ["enable-method", "acknowledge", "disable"],
  })
})

test("#given enable with the phrase method #when the ceremony starts #then the method and gate reach enable, the call answers in_progress at once, and status settles to the created outcome", async () => {
  const phraseGate = gate(true)
  const f = await setup({ phraseGate })
  const finish = Promise.withResolvers<undefined>()
  const seen: { method?: string; gate?: PhraseGate }[] = []
  f.runtime.enableSync = async (input) => {
    seen.push({
      ...(input.method !== undefined && { method: input.method }),
      ...(input.phraseGate !== undefined && { gate: input.phraseGate }),
    })
    input.onCeremony?.("phrase")
    await finish.promise
    return { kind: "joined", created: true }
  }
  const a = owner("a")
  expect(await f.call("enable", a.context, { method: "phrase" })).toEqual({ kind: "in_progress", method: "phrase" })
  expect(seen).toEqual([{ method: "phrase", gate: phraseGate }])
  expect(await f.call("status", a.context)).toMatchObject({ enable: { kind: "in_progress", method: "phrase" } })
  finish.resolve(undefined)
  await f.coordinator.dispose()
})

test("#given an enable request with an unknown field #when it arrives #then it is refused before any account work", async () => {
  const f = await setup()
  expect(await f.call("enable", owner("a").context, { method: "phrase", words: "x" })).toEqual({
    kind: "refused",
    reason: "Invalid enable request.",
  })
  expect(f.counts().begins).toBe(0)
})

test("#given a void phrase notice, another process's ceremony, or an unreadable notice #when status is read #then the notice, an in_progress enable, or phraseUnresolved is reported", async () => {
  const f = await setup()
  const a = owner("a")
  f.runtime.phraseNoticeStatus = async () => ({ phraseVoid: { purpose: "genesis" } })
  expect(await f.call("status", a.context)).toMatchObject({ enable: null, phraseVoid: { purpose: "genesis" } })
  f.runtime.phraseNoticeStatus = async () => ({ inProgress: true })
  expect(await f.call("status", a.context)).toMatchObject({ enable: { kind: "in_progress" } })
  f.runtime.phraseNoticeStatus = async () => {
    throw new Error("unreadable")
  }
  expect(await f.call("status", a.context)).toMatchObject({ phraseUnresolved: true })
})

test("#given an acknowledge request #when it arrives #then only the named notice reaches the runtime, a malformed one is refused, and an unwired host answers unavailable", async () => {
  const f = await setup()
  const a = owner("a")
  expect(await f.call("acknowledge", a.context, { notice: "phrase_void", purpose: "genesis" })).toMatchObject({
    kind: "unavailable",
  })
  const seen: { purpose: string; credentialId?: string }[] = []
  f.runtime.acknowledgePhraseVoid = async (input) => {
    seen.push({ purpose: input.purpose, ...(input.credentialId !== undefined && { credentialId: input.credentialId }) })
    return { ok: true }
  }
  expect(
    await f.call("acknowledge", a.context, { notice: "phrase_void", purpose: "rotate", credentialId: "c1" }),
  ).toEqual({
    ok: true,
  })
  expect(seen).toEqual([{ purpose: "rotate", credentialId: "c1" }])
  expect(await f.call("acknowledge", a.context, { notice: "other", purpose: "genesis" })).toEqual({
    kind: "refused",
    reason: "Invalid acknowledge request.",
  })
})

test("#given the engine refuses phrase creation with a reason #when enable answers over RPC #then the reason reaches the wire", async () => {
  const f = await setup()
  f.runtime.enableSync = async () => ({ kind: "phrase_unavailable", reason: "service-floor-off" })
  expect(await f.call("enable", owner("a").context, { method: "phrase" })).toEqual({
    kind: "phrase_unavailable",
    reason: "service-floor-off",
  })
})

test("#given an unresolved local phrase read and a verified-chain reader #when status is read #then the enroll void notice from the verified chain is shown", async () => {
  const f = await setup()
  const seen: string[] = []
  f.runtime.phraseNoticeStatus = async () => ({ phraseUnresolved: true })
  f.runtime.verifiedPhraseNoticeStatus = async (input) => {
    seen.push(input.account)
    return { phraseVoid: { purpose: "enroll" } }
  }
  const status = await f.call("status", owner("a").context)
  expect(status).toMatchObject({ phraseVoid: { purpose: "enroll" } })
  expect(status).not.toHaveProperty("phraseUnresolved")
  expect(seen.length).toBe(1)
})

test("#given a status poll whose phrase-verify read stays unavailable, alternating with device reads that succeed #when the desktop keeps polling #then the cause warns once, under the status verify path, never as a generic read (#13617)", async () => {
  const warnings: { message: string; fields: Record<string, unknown> }[] = []
  const f = await setup({ warn: (message, fields) => warnings.push({ message, fields }) })
  f.runtime.phraseNoticeStatus = async () => ({ phraseUnresolved: true })
  f.runtime.verifiedPhraseNoticeStatus = async () => {
    throw new Error("chain read failed")
  }
  const a = owner("a")
  for (let poll = 0; poll < 3; poll += 1) {
    expect(await f.call("status", a.context)).toMatchObject({ phraseUnresolved: true })
    expect(await f.call("devices", a.context)).not.toHaveProperty("kind", "unavailable")
  }
  expect(warnings).toEqual([
    {
      message: "memory sync phrase_verify unavailable",
      fields: { path: "phrase_verify", code: "operation_failed", error: "Error" },
    },
  ])
})

test("#given the engine refuses phrase creation naming devices to update #when enable answers over RPC #then the device labels reach the wire (per-account phrase gate)", async () => {
  const f = await setup()
  const devices = [{ label: "Work MacBook", kind: "desktop", platform: "macos", lastSyncAt: "2026-11-19T10:00:00Z" }]
  f.runtime.enableSync = async () => ({ kind: "phrase_unavailable", reason: "service-floor-off", devices })
  expect(await f.call("enable", owner("a").context, { method: "phrase" })).toEqual({
    kind: "phrase_unavailable",
    reason: "service-floor-off",
    devices,
  })
})
