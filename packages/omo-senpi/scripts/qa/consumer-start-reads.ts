// Linux: bun packages/omo-senpi/scripts/qa/consumer-start-reads.ts [200|20000|160000] [--drops]
// Copy this file to the same path on the baseline to compare identical workloads.
import { Database } from "bun:sqlite"
import { strict as assert } from "node:assert"
import { mkdtempSync, readFileSync, rmSync, statSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"

import { createFakeDeliveryService } from "../../src/components/thread/consumer/testing/fake-delivery-service"
import { OPEN_STATES } from "../../src/components/thread/gateway/constants"
import { gatewayDatabasePath } from "../../src/components/thread/gateway/paths"
import { createGatewayStore } from "../../src/components/thread/gateway/store"
import { startThreadWakeAtSession, type ThreadWakeLatch } from "../../src/components/thread/wake/runtime"

const rows = Number(process.argv[2] ?? 160_000)
assert([200, 20_000, 160_000].includes(rows))
const agentDir = mkdtempSync(join(tmpdir(), "consumer-reads-"))
const path = gatewayDatabasePath(agentDir)

function rchar(): number {
  return Number(/^rchar: (\d+)/m.exec(readFileSync("/proc/self/io", "utf8"))?.[1])
}

async function seed(): Promise<void> {
  const setup = createGatewayStore({ agentDir })
  await setup.identity()
  await setup.dispose()
  const db = new Database(path)
  try {
    db.exec(`WITH RECURSIVE ids(n) AS (VALUES(1) UNION ALL SELECT n+1 FROM ids WHERE n < ${rows})
      INSERT INTO deliveries (delivery_id, target_durable_id, seq, sender, envelope, body, bytes, mode_requested,
        state, root_id, hop, created_at, updated_at, expires_at)
      SELECT 'd'||n, 's'||(n % 1024), n, 'session:s', '{"provenance":{"workspace":"w","project":"p"}}',
        printf('%03000d', n), 3000, 'auto', CASE WHEN n <= 5 THEN 'queued' ELSE 'applied' END,
        'r', 1, 1, 1, 9999999999999 FROM ids`)
    console.log(db.query(`EXPLAIN QUERY PLAN SELECT target_durable_id, json_extract(envelope, '$.provenance.device'),
      state, admitted_by, ledger_id FROM deliveries WHERE state IN ${OPEN_STATES} ORDER BY target_durable_id`).all())
  } finally {
    db.close()
  }
}

async function measure(drops: boolean): Promise<void> {
  const store = createGatewayStore({ agentDir })
  const latch: ThreadWakeLatch = {}
  const starts: number[] = []
  let listings = 0
  try {
    await store.identity()
    const rssBefore = process.memoryUsage.rss()
    const start = performance.now()
    const before = rchar()
    if (drops) {
      startThreadWakeAtSession({ mode: "tui" }, {
        options: {
          env: { HOME: agentDir },
          latch,
          minimumEngine: "2026.12.1",
          store: {
            ...store,
            intakeMarks: {
              ...store.intakeMarks,
              openSessions: () => {
                listings++
                return store.intakeMarks.openSessions()
              },
            },
          },
          deliveries: async () => {
            starts.push(Math.round(performance.now() - start))
            const service = createFakeDeliveryService({ admitted: true })
            setTimeout(service.drop, 1_000)
            return service.port
          },
        },
        agentDir: () => agentDir,
        sessionsDirectory: () => join(agentDir, "sessions"),
        settings: () => ({ sameDevice: false, wakeLimit: 0 }),
        engineVersion: "2026.12.1",
        ensureHost: undefined,
        warn: console.warn,
        scope: { runInAsyncScope: (fn) => fn() },
      })
      const running = latch.running?.get(agentDir)
      assert(running)
      await running.ready
      await new Promise<void>((resolve) => setTimeout(resolve, 62_000 - (performance.now() - start)))
      assert(starts.length >= 2 && listings >= starts.length)
    } else {
      assert.equal((await store.intakeMarks.openSessions()).length, 5)
    }
    const bytes = rchar() - before
    console.log(JSON.stringify({ rows, drops, bytes, rssBefore, rssAfter: process.memoryUsage.rss(),
      elapsedMs: Math.round(performance.now() - start), starts, listings, dbBytes: statSync(path).size }))
  } finally {
    await latch.running?.get(agentDir)?.stop()
    await store.dispose()
  }
}

try {
  await seed()
  await measure(process.argv.includes("--drops"))
} finally {
  rmSync(agentDir, { recursive: true, force: true })
}
