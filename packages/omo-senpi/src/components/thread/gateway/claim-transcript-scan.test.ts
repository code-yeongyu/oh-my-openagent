import { afterEach, describe, expect, test } from "bun:test"
import { randomUUID } from "node:crypto"
import { appendFileSync, readFileSync, renameSync, truncateSync, writeFileSync } from "node:fs"
import { join } from "node:path"

import { SESSION_CONTROL_DELIVERY_TYPE, SESSION_RELEASED_ENTRY_TYPE } from "./constants"
import { createInboxDrain } from "./drain"
import { processStartTime } from "./process-identity"
import { FakeSessionRuntime } from "./testing/fake-runtime"
import { createGatewayHarness, type GatewayHarness } from "./testing/harness"
import { settled } from "./testing/settled"
import { createTranscriptScanCache, scanTranscript } from "./transcript-scan"
import type { DeliveryRow, ProcessIdentity } from "./types"

let harness: GatewayHarness | undefined

afterEach(async () => {
  await harness?.dispose()
  harness = undefined
})

async function spawnLiveHolder(
  runtimeInstance: string,
): Promise<{ readonly identity: ProcessIdentity; readonly stop: () => Promise<void> }> {
  const child = Bun.spawn(["cat"], { stdin: "pipe", stdout: "ignore", stderr: "ignore" })
  const startTime = await processStartTime(child.pid)
  if (startTime === null && process.platform !== "win32") throw new Error("missing holder process start time")
  let stopped: Promise<void> | undefined
  return {
    identity: {
      pid: child.pid,
      process_start_time: startTime,
      instance_id: randomUUID(),
      runtime_instance: runtimeInstance,
    },
    stop: () => {
      stopped ??= (async () => {
        child.stdin.end()
        await child.exited
      })()
      return stopped
    },
  }
}

function readProcessRchar(): number | null {
  try {
    const match = /^rchar:\s*(\d+)/m.exec(readFileSync("/proc/self/io", "utf8"))
    return match === null ? null : Number(match[1])
  } catch {
    return null
  }
}

function padTranscriptToBytes(path: string, targetBytes: number): void {
  const line = `${JSON.stringify({ type: "message", message: { role: "assistant", content: [{ type: "text", text: "x".repeat(64 * 1024) }] } })}\n`
  const chunks: string[] = []
  let total = 0
  while (total < targetBytes) {
    chunks.push(line)
    total += Buffer.byteLength(line)
  }
  appendFileSync(path, chunks.join(""))
}

describe("omo#18471: incremental transcript scanning across live-claimant sweeps", () => {
  test("three sweeps over an unchanged 50 MB transcript read once at most, then skip re-reading", async () => {
    const h = (harness = createGatewayHarness())
    h.session("A")
    h.phantom("B")
    const runtime = new FakeSessionRuntime(join(h.agentDir, "sessions", "B.jsonl"), "B", h.agentDir)
    padTranscriptToBytes(runtime.sessionPath, 50 * 1024 * 1024)

    const sent = await h.get("A").engine.deliver({
      sender: { kind: "session", durable_id: "A" },
      target: "B",
      text: "claimed by live host",
    })
    if (sent.kind !== "ok") throw new Error(`unexpected deliver failure: ${sent.error.code}`)

    const holder = await spawnLiveHolder("host-live-50mb")
    try {
      const store = h.store()
      const crashing = createInboxDrain({
        store,
        runtime,
        durableId: "B",
        sessionPath: () => runtime.sessionPath,
        now: () => h.clock.now,
        _test: {
          identity: holder.identity,
          afterClaim: (_row: DeliveryRow) => {
            throw new Error("simulated stall after claim")
          },
        },
      })
      expect((await settled(crashing.drain({ reason: "start" }))).error?.message).toContain("simulated stall")

      h.clock.now += 120_000

      const rchar0 = readProcessRchar()
      const r1 = await store.reconcile({
        now: h.clock.now,
        target_durable_id: "B",
        self: null,
        ledger: { pending: [], emitted: [] },
        session_path: runtime.sessionPath,
      })
      const rchar1 = readProcessRchar()
      expect(r1.dual_runtime).toEqual([sent.delivery_id])

      const r2 = await store.reconcile({
        now: h.clock.now + 20_000,
        target_durable_id: "B",
        self: null,
        ledger: { pending: [], emitted: [] },
        session_path: runtime.sessionPath,
      })
      expect(r2.dual_runtime).toEqual([sent.delivery_id])

      const r3 = await store.reconcile({
        now: h.clock.now + 40_000,
        target_durable_id: "B",
        self: null,
        ledger: { pending: [], emitted: [] },
        session_path: runtime.sessionPath,
      })
      const rchar3 = readProcessRchar()
      expect(r3.dual_runtime).toEqual([sent.delivery_id])

      if (rchar0 !== null && rchar1 !== null && rchar3 !== null) {
        expect(rchar1 - rchar0).toBeGreaterThanOrEqual(50 * 1024 * 1024)
        expect(rchar3 - rchar1).toBeLessThan(10 * 1024 * 1024)
      }
    } finally {
      await holder.stop()
    }
  })

  test("appended release record between two sweeps settles the row, and a truncated or replaced file rescans from start", async () => {
    const h = (harness = createGatewayHarness())
    h.session("A")
    h.phantom("B")
    const runtime = new FakeSessionRuntime(join(h.agentDir, "sessions", "B.jsonl"), "B", h.agentDir)
    padTranscriptToBytes(runtime.sessionPath, 2 * 1024 * 1024)

    const sent = await h.get("A").engine.deliver({
      sender: { kind: "session", durable_id: "A" },
      target: "B",
      text: "release appended later",
    })
    if (sent.kind !== "ok") throw new Error(`unexpected deliver failure: ${sent.error.code}`)

    const holder = await spawnLiveHolder("host-append-test")
    try {
      const store = h.store()
      const crashing = createInboxDrain({
        store,
        runtime,
        durableId: "B",
        sessionPath: () => runtime.sessionPath,
        now: () => h.clock.now,
        _test: {
          identity: holder.identity,
          afterClaim: (_row: DeliveryRow) => {
            throw new Error("simulated stall")
          },
        },
      })
      await settled(crashing.drain({ reason: "start" }))

      const firstSweep = await store.reconcile({
        now: h.clock.now + 5_000,
        target_durable_id: "B",
        self: null,
        ledger: { pending: [], emitted: [] },
        session_path: runtime.sessionPath,
      })
      expect(firstSweep.dual_runtime).toEqual([sent.delivery_id])

      appendFileSync(
        runtime.sessionPath,
        `${JSON.stringify({
          type: "custom",
          customType: SESSION_RELEASED_ENTRY_TYPE,
          data: { host_instance: "host-append-test", released_at: new Date(h.clock.now + 10_000).toISOString() },
        })}\n${JSON.stringify({
          type: "custom_message",
          customType: SESSION_CONTROL_DELIVERY_TYPE,
          details: { delivery_id: sent.delivery_id },
        })}\n`,
      )

      const secondSweep = await store.reconcile({
        now: h.clock.now + 20_000,
        target_durable_id: "B",
        self: null,
        ledger: { pending: [], emitted: [] },
        session_path: runtime.sessionPath,
      })
      expect(secondSweep.dual_runtime).toEqual([])
      expect((await store.deliveryView(sent.delivery_id))?.row.state).toBe("applied")

      const sent2 = await h.get("A").engine.deliver({
        sender: { kind: "session", durable_id: "A" },
        target: "B",
        text: "after file replace",
      })
      if (sent2.kind !== "ok") throw new Error(`unexpected deliver failure: ${sent2.error.code}`)

      const crashing2 = createInboxDrain({
        store,
        runtime,
        durableId: "B",
        sessionPath: () => runtime.sessionPath,
        now: () => h.clock.now + 25_000,
        _test: {
          identity: holder.identity,
          afterClaim: (_row: DeliveryRow) => {
            throw new Error("simulated stall 2")
          },
        },
      })
      await settled(crashing2.drain({ reason: "start" }))

      const replacementPath = `${runtime.sessionPath}.replacement`
      writeFileSync(
        replacementPath,
        `${JSON.stringify({
          type: "custom",
          customType: SESSION_RELEASED_ENTRY_TYPE,
          data: { host_instance: "host-append-test", released_at: new Date(h.clock.now + 30_000).toISOString() },
        })}\n${JSON.stringify({
          type: "custom_message",
          customType: SESSION_CONTROL_DELIVERY_TYPE,
          details: { delivery_id: sent2.delivery_id },
        })}\n`,
      )
      renameSync(replacementPath, runtime.sessionPath)

      const afterReplace = await store.reconcile({
        now: h.clock.now + 40_000,
        target_durable_id: "B",
        self: null,
        ledger: { pending: [], emitted: [] },
        session_path: runtime.sessionPath,
      })
      expect(afterReplace.dual_runtime).toEqual([])
      expect((await store.deliveryView(sent2.delivery_id))?.row.state).toBe("applied")

      const sent3 = await h.get("A").engine.deliver({
        sender: { kind: "session", durable_id: "A" },
        target: "B",
        text: "after truncate",
      })
      if (sent3.kind !== "ok") throw new Error(`unexpected deliver failure: ${sent3.error.code}`)
      const crashing3 = createInboxDrain({
        store,
        runtime,
        durableId: "B",
        sessionPath: () => runtime.sessionPath,
        now: () => h.clock.now + 45_000,
        _test: {
          identity: holder.identity,
          afterClaim: (_row: DeliveryRow) => {
            throw new Error("simulated stall 3")
          },
        },
      })
      await settled(crashing3.drain({ reason: "start" }))
      truncateSync(runtime.sessionPath, 0)
      writeFileSync(
        runtime.sessionPath,
        `${JSON.stringify({
          type: "custom",
          customType: SESSION_RELEASED_ENTRY_TYPE,
          data: { host_instance: "host-append-test", released_at: new Date(h.clock.now + 50_000).toISOString() },
        })}\n`,
      )
      const afterTruncate = await store.reconcile({
        now: h.clock.now + 25 * 60 * 60 * 1000,
        target_durable_id: "B",
        self: null,
        ledger: { pending: [], emitted: [] },
        session_path: runtime.sessionPath,
      })
      expect(afterTruncate.dual_runtime).toEqual([])
      const view3 = await store.deliveryView(sent3.delivery_id)
      expect(view3?.row.state).toBe("refused")
      expect(view3?.row.reason).toBe("expired")
    } finally {
      await holder.stop()
    }
  })

  test("scanTranscript reads zero bytes on unchanged repeats and bounds its cache at 128 entries", () => {
    const h = (harness = createGatewayHarness())
    const path = join(h.agentDir, "sessions", "direct-scan.jsonl")
    writeFileSync(path, "")
    padTranscriptToBytes(path, 4 * 1024 * 1024)
    const cache = createTranscriptScanCache()

    const r0 = readProcessRchar()
    const f1 = scanTranscript(cache, path)
    const r1 = readProcessRchar()
    const f2 = scanTranscript(cache, path)
    const f3 = scanTranscript(cache, path)
    const r3 = readProcessRchar()

    expect(f1.releases.size).toBe(0)
    expect(f2.releases.size).toBe(0)
    expect(f3.releases.size).toBe(0)
    if (r0 !== null && r1 !== null && r3 !== null) {
      expect(r1 - r0).toBeGreaterThanOrEqual(4 * 1024 * 1024)
      expect(r3 - r1).toBeLessThan(4096)
    }

    for (let i = 0; i < 140; i++) {
      const p = join(h.agentDir, "sessions", `evict-${i}.jsonl`)
      writeFileSync(p, "\n")
      scanTranscript(cache, p)
    }
    expect(cache.size).toBeLessThanOrEqual(128)
  })
})
