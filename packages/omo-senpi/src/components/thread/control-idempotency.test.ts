import { afterEach, describe, expect, test } from "bun:test"

import { createRemoteThreadFixture } from "./thread-remote-fixture"
import type { ThreadHostSession } from "./tools"

// #14995: a control call repeated under its idempotency key answers the first outcome and acts once on every surface,
// because the key is admitted in the thread core (control/receipts.ts), not in the tool wrapper alone.
// #14323: a refusal answered before anything acted is not the key's outcome, so the call the refusal told the caller to
// retry runs again under the same key; an outcome after something acted is still replayed.

const { account, surface, cleanup } = createRemoteThreadFixture()
afterEach(cleanup)

const recordsOn = (sent: readonly { rpc?: Record<string, unknown> }[], type: string) =>
  sent.filter((entry) => entry.rpc?.["type"] === type).length

describe("X1a finding 1: a thread the SDK creates on another device", () => {
  test("#given the SDK creates a thread on device b with a first prompt #when it runs #then the prompt reaches b as the person's prompt, as the tool's does", async () => {
    const a = account()
    const sdk = surface(a.remote).sdk()
    const created = await sdk.create({ device: "b", prompt: "start here" })
    expect(created).toMatchObject({ kind: "ok", device: "b", prompt: { delivery: { kind: "started" } } })
    expect(a.sent.filter((entry) => entry.rpc?.["type"] === "prompt")).toEqual([
      expect.objectContaining({ rpc: expect.objectContaining({ message: "start here" }) }),
    ])
  })
})

describe("#14995 the idempotency key on a thread SDK control call", () => {
  test("#given a close on this device #when the script repeats it under the same key #then the holder closes once and the repeat answers the first outcome", async () => {
    const s = surface(account().remote)
    const sdk = s.sdk()
    const first = await sdk.close({ thread: "dur-local", idempotency_key: "k-close" })
    const again = await sdk.close({ thread: "dur-local", idempotency_key: "k-close" })
    expect(first).toMatchObject({ kind: "ok", closed: true })
    expect(again).toEqual(first)
    expect(s.closed).toHaveLength(1)
  })

  test("#given an interrupt of a thread on device b #when the script repeats it under the same key #then b's engine is interrupted once", async () => {
    const a = account()
    const sdk = surface(a.remote).sdk()
    const first = await sdk.interrupt({ thread: "dur-on-b", idempotency_key: "k-int" })
    const again = await sdk.interrupt({ thread: "dur-on-b", idempotency_key: "k-int" })
    expect(again).toEqual(first)
    expect(recordsOn(a.sent, "interrupt")).toBe(1)
  })

  test.each(["sdk", "tool"] as const)(
    "#given an interrupt of a thread on device b whose reply the relay lost after b's engine acted #when the %s repeats it under the same key #then b's engine is interrupted once",
    async (via) => {
      const a = account({ losesReplyOf: { type: "interrupt", count: 1 } })
      const s = surface(a.remote)
      const sdk = s.sdk()
      const interrupt = () =>
        via === "sdk"
          ? sdk.interrupt({ thread: "dur-on-b", idempotency_key: "k-lost" })
          : s.run("thread_interrupt", { thread: "dur-on-b", idempotency_key: "k-lost" })
      const lost = await interrupt()
      const again = await interrupt()
      expect(recordsOn(a.sent, "interrupt")).toBe(1)
      // The uncertain answer is the relay's own sentence, which carries no template provenance: the receipt records its
      // code and details, and a repeat answers those with the code's fixed text (#14951 ruling c).
      const { message: _message, next_action: _next, ...recorded } = (lost as { error: Record<string, unknown> }).error
      expect(again as unknown).toEqual({
        kind: "error",
        error: { ...recorded, message: expect.any(String), next_action: expect.any(String) },
      })
    },
  )

  test("#given a rename under a used key with another name #when it runs #then idempotency_conflict and the second name is never set", async () => {
    const s = surface(account().remote)
    const sdk = s.sdk()
    await sdk.rename({ thread: "dur-local", name: "first", idempotency_key: "k-ren" })
    const conflicting = await sdk.rename({ thread: "dur-local", name: "second", idempotency_key: "k-ren" })
    expect(conflicting).toMatchObject({ kind: "error", error: { code: "idempotency_conflict" } })
    expect(s.setSessionName.mock.calls.map(([, name]) => name)).toEqual(["first"])
  })

  test("#given the store committed the admission and lost its reply #when the script repeats the close under its key #then it closes once", async () => {
    const s = surface(account().remote, { loseAdmissionReply: 1 })
    const sdk = s.sdk()
    const lost = await sdk.close({ thread: "dur-local", idempotency_key: "k-lost" })
    expect(lost).toMatchObject({ kind: "error", error: { code: "internal_error" } })
    const retried = await sdk.close({ thread: "dur-local", idempotency_key: "k-lost" })
    expect(retried).toMatchObject({ kind: "ok", closed: true })
    expect(s.closed).toHaveLength(1)
  })

  test("#given no key #when the script closes twice #then each call is its own operation", async () => {
    const s = surface(account().remote)
    const sdk = s.sdk()
    await sdk.close({ thread: "dur-local" })
    await sdk.close({ thread: "dur-local" })
    expect(s.closed).toHaveLength(2)
  })
})

describe("#14323 a refusal answered before anything acted is not stored under the key", () => {
  test("#given b is offline #when thread_interrupt under a key is refused device_offline and b comes online #then the same keyed call interrupts b once", async () => {
    const a = account({ online: false })
    const s = surface(a.remote)
    const refused = await s.run("thread_interrupt", { thread: "dur-on-b", idempotency_key: "k-off" })
    expect(refused).toMatchObject({ kind: "error", error: { code: "device_offline" } })
    a.setOnline("b", true)
    const retried = await s.run("thread_interrupt", { thread: "dur-on-b", idempotency_key: "k-off" })
    expect(retried).toMatchObject({ kind: "ok" })
    const repeated = await s.run("thread_interrupt", { thread: "dur-on-b", idempotency_key: "k-off" })
    expect(repeated).toEqual(retried)
    expect(recordsOn(a.sent, "interrupt")).toBe(1)
  })

  test("#given b is offline #when the script's keyed set_model is refused device_offline and b comes online #then the same keyed call switches b's model once", async () => {
    const a = account({ online: false })
    const sdk = surface(a.remote).sdk()
    const args = { thread: "dur-on-b", model: "claude-opus", provider: "anthropic", idempotency_key: "k-model" }
    expect(await sdk.set_model(args)).toMatchObject({ kind: "error", error: { code: "device_offline" } })
    a.setOnline("b", true)
    const retried = await sdk.set_model(args)
    expect(retried).toMatchObject({ kind: "ok" })
    expect(await sdk.set_model(args)).toEqual(retried)
    expect(recordsOn(a.sent, "set_model")).toBe(1)
  })

  test("#given b is offline #when a keyed rename is refused device_offline and b comes online #then the same keyed call renames once", async () => {
    const a = account({ online: false })
    const s = surface(a.remote)
    const args = { thread: "dur-on-b", name: "renamed", idempotency_key: "k-rename" }
    expect(await s.run("thread_rename", args)).toMatchObject({ kind: "error", error: { code: "device_offline" } })
    a.setOnline("b", true)
    expect(await s.run("thread_rename", args)).toMatchObject({ kind: "ok", name: "renamed" })
    expect(recordsOn(a.sent, "set_session_name")).toBe(1)
  })

  test("#given the only device named studio is offline #when a keyed thread_create there is refused device_offline and it comes online #then the same keyed call creates the thread", async () => {
    const a = account({ online: false })
    const s = surface(a.remote)
    const args = { device: "studio", name: "on studio", idempotency_key: "k-create" }
    expect(await s.run("thread_create", args)).toMatchObject({ kind: "error", error: { code: "device_offline" } })
    a.setOnline("b", true)
    const created = await s.run("thread_create", args)
    expect(created).toMatchObject({ kind: "ok" })
    expect(await s.run("thread_create", args)).toMatchObject({ kind: "ok", deduplicated: true })
  })

  test("#given a thread this device does not know #when a keyed close is refused not_found and the thread then exists #then the same keyed call closes it", async () => {
    const sessions: ThreadHostSession[] = []
    const s = surface(account().remote, { sessions })
    const args = { thread: "dur-local", idempotency_key: "k-later" }
    expect(await s.run("thread_close", args)).toMatchObject({ kind: "error", error: { code: "not_found" } })
    sessions.push({
      sessionId: "route-local",
      durableSessionId: "dur-local",
      cwd: process.cwd(),
      name: "local peer",
      status: "open",
    })
    expect(await s.run("thread_close", args)).toMatchObject({ kind: "ok", closed: true })
    expect(s.closed).toHaveLength(1)
  })

  test("#given b is offline #when a keyed thread_send is refused device_offline and b comes online #then the same keyed send delivers once", async () => {
    const a = account({ online: false })
    const s = surface(a.remote)
    const args = { thread: "dur-on-b", message: "hello b", idempotency_key: "k-send" }
    expect(await s.run("thread_send", args)).toMatchObject({ kind: "error", error: { code: "device_offline" } })
    a.setOnline("b", true)
    const delivered = await s.run("thread_send", args)
    expect(delivered).toMatchObject({ kind: "ok" })
    const repeated = await s.run("thread_send", args)
    expect(repeated).toMatchObject({ kind: "ok", deduplicated: true })
    expect(recordsOn(a.sent, "admit_external_message")).toBe(1)
  })

  test("#given a keyed interrupt b's engine already took #when it is repeated #then the stored answer replays and b is not interrupted again", async () => {
    const a = account()
    const sdk = surface(a.remote).sdk()
    const first = await sdk.interrupt({ thread: "dur-on-b", idempotency_key: "k-took" })
    expect(first).toMatchObject({ kind: "ok" })
    expect(await sdk.interrupt({ thread: "dur-on-b", idempotency_key: "k-took" })).toEqual(first)
    expect(recordsOn(a.sent, "interrupt")).toBe(1)
  })
})
