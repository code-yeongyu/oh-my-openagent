import { afterEach, expect, test } from "bun:test"

import { assembleOmoSdk } from "../omo-sdk/assembly"
import { storedKey } from "./control/receipt-record"
import { hashArgs } from "./gateway/hash-args"
import { createRemoteThreadFixture } from "./thread-remote-fixture"

// #14951 design ruling on review 6064335726: one receipt book, two projections. The SDK's keyed control answer carries
// `receipt_expires_at`, its own receipt's expiry, on the controls whose registry rows declare that projection
// (threads.interrupt, threads.setModel, threads.unload); the thread tool's answer keeps the shipped thread contract
// without it. A control whose row is still unresolved (threads.close, create, rename, setReasoning, archive) declares no
// projection, so its SDK answer is the tool's answer exactly.

const { account, surface, cleanup } = createRemoteThreadFixture()
afterEach(cleanup)

test("#given the same keyed close through the tool and through the SDK #when each runs #then neither answer carries receipt_expires_at and they are equal", async () => {
  const toolSide = surface(account().remote)
  const sdkSide = surface(account().remote)
  const args = { thread: "dur-local", idempotency_key: "k-projection" }

  const viaTool = (await toolSide.run("thread_close", args)) as Record<string, unknown>
  const viaSdk = (await sdkSide.sdk().close(args)) as Record<string, unknown>

  expect("receipt_expires_at" in viaTool).toBe(false)
  expect("receipt_expires_at" in viaSdk).toBe(false)
  expect(viaSdk).toEqual(viaTool)
})

test("#given a keyed unload through the SDK #when it runs #then its answer carries its own receipt's expiry", async () => {
  const remote = account().remote
  const side = surface(remote, { unload: { reply: { outcome: "unloaded" } } })
  const root = assembleOmoSdk(
    {
      agentDir: side.agentDir,
      cwd: process.cwd(),
      uid: 501,
      user: "qa",
      ports: { host: side.host, store: side.store, remote },
    },
    {},
  )
  const args = { thread: "dur-local", idempotency_key: "k-projection" }

  const answer = (await root.threads.unload(args)) as unknown as Record<string, unknown>
  expect(answer["kind"]).toBe("ok")

  const stored = await side.store.toolReceiptBegin({
    principal: "cli:501",
    operation: "thread_unload",
    idempotency_key: storedKey("cli:501", "thread_unload", "k-projection"),
    now: Date.now(),
    args_hash: hashArgs(args),
  })
  expect(stored.kind).toBe("replay")
  expect(answer["receipt_expires_at"]).toBe(new Date(stored.kind === "replay" ? stored.expires_at : 0).toISOString())
})
