import { afterEach, expect, test } from "bun:test"

import { THREAD_READ_MAX_BYTES, type ThreadToolResult } from "../../packages/omo-senpi/src/components/thread/contracts"
import { createReceipts } from "../../packages/omo-senpi/src/components/thread/control/receipts"
import {
  THREAD_OPERATION_ERROR_CODES,
  type ThreadOperationErrorCode,
} from "../../packages/omo-senpi/src/components/thread/operation-errors"
import { readTranscript, type ThreadTranscriptReadResult } from "../../packages/omo-senpi/src/components/thread/reader"
import { B_ROW, createRemoteThreadFixture } from "../../packages/omo-senpi/src/components/thread/thread-remote-fixture"
import { runEffectScenarios } from "./conformance-run"
import { scenarioRuns } from "./fakes/setup"
import { allRows, loadDomainFiles } from "./registry"
import { runs } from "./runs/threads"

const rows = allRows(loadDomainFiles())
const sdk = [...runs, ...scenarioRuns(["threads.send", "threads.create"])]
const { account, surface, cleanup } = createRemoteThreadFixture()
afterEach(cleanup)

// The SDK table doesn't exercise every refusal. These calls use a real gateway and the session fixture,
// including its peer's admission replies. A retained key can be in flight without any wall-clock wait.
type Operation = () => Promise<ThreadToolResult | ThreadTranscriptReadResult>
const message = { thread: "dur-on-b", message: "hello" }
const operations: Partial<Record<ThreadOperationErrorCode, Operation>> = {
  foreign_live_owner: () =>
    surface(account().remote, { closeOutcome: "held_elsewhere" }).run("thread_close", { thread: "dur-local" }),
  prompt_not_started: () =>
    surface(account({ admitRefuse: "provider_credentials_missing" }).remote).run("thread_send", message),
  reply_target_mismatch: () =>
    surface(account().remote, {
      callerReplySenders: () => [{ session_id: "dur-on-b", name: "local peer" }],
    }).run("thread_send", { ...message, thread: "local peer" }),
  not_steerable: () =>
    surface(account().remote).run("thread_send", { ...message, delivery: "steer", expected_turn_id: "3" }),
  chain_count_limit: () => surface(account({ refuse: "chain_count_limit" }).remote).run("thread_send", message),
  relay_requires_paid_plan: () => surface(account({ plan: "plan_required" }).remote).run("thread_send", message),
  delivered_unconfirmed: () => {
    const peer = account({ admitOutcome: { kind: "uncertain", reason: "delivered_unconfirmed" } })
    return surface(peer.remote).run("thread_send", message)
  },
  message_too_large: async () =>
    readTranscript({ kind: "live", entries: () => [] }, { max_bytes: THREAD_READ_MAX_BYTES + 1 }),
  target_retired: async () => {
    const peer = account({ rows: [B_ROW] })
    const { run } = surface(peer.remote, { sessionsDirectory: true })
    expect(await run("thread_close", { thread: "dur-on-b" })).toMatchObject({ kind: "ok", closed: true })
    peer.live.clear()
    return run("thread_read", { thread: "dur-on-b" })
  },
  internal_error: () =>
    surface(account().remote, { loseAdmissionReply: 1 }).sdk().close({ thread: "dur-local", idempotency_key: "lost" }),
  idempotency_conflict: async () => {
    const client = surface(account().remote).sdk()
    const key = { thread: "dur-local", idempotency_key: "rename" }
    expect(await client.rename({ ...key, name: "first" })).toMatchObject({ kind: "ok" })
    return client.rename({ ...key, name: "second" })
  },
  idempotency_in_progress: async () => {
    const { store } = surface(account().remote)
    const receipts = createReceipts(store, store.now)
    const key = { operation: "thread_rename", principal: "cli:501", idempotency_key: "busy" } as const
    const input = { thread: "dur-local", name: "first" }
    expect(await receipts.admit(key, input)).toMatchObject({ kind: "run" })
    const second = await receipts.admit({ ...key }, input)
    if (second.kind !== "answer") throw new Error("the second rename acquired an active receipt")
    return second.result
  },
}

test.each(THREAD_OPERATION_ERROR_CODES)("a thread operation emits %s", async (code) => {
  const operation = operations[code]
  if (operation) {
    expect(await operation()).toMatchObject({ kind: "error", error: { code } })
    return
  }
  const run = sdk.find(({ scenario }) => scenario.refusal === code && scenario.refusal_from !== "value")
  if (!run) throw new Error(`No thread operation exercises ${code}`)
  const [answer] = await runEffectScenarios(rows, [run])
  expect(answer).toMatchObject({ code, codeSource: "root" })
})
