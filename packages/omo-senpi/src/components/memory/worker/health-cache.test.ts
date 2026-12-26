import { afterEach, expect, spyOn, test } from "bun:test"
import { mkdtemp, rm } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"

import * as memoryFs from "@oh-my-opencode/memory-core/fs"

import type { ReflectionCompletionRecord } from "./completion-contracts"
import { writeCompletionRecord } from "./completion-records"
import { readReflectionHealth } from "./health"

const roots: string[] = []
afterEach(async () => Promise.all(roots.splice(0).map((root) => rm(root, { recursive: true, force: true }))))

const now = Date.parse("2026-08-12T05:00:00.000Z")

function failed(run: number, status: "pending" | "consumed" = "consumed"): ReflectionCompletionRecord {
  const at = `2026-08-12T0${run}:00:00.000Z`
  return {
    schemaVersion: 1,
    runId: `reflection-run-${run}`,
    identity: "agent-test",
    category: "quick",
    conversationIds: ["session-1"],
    trigger: "step-count",
    outcome: "failed",
    reason: "child_exit",
    startedAt: at,
    finishedAt: at,
    delivery: { status },
  } as ReflectionCompletionRecord
}

async function completions(...records: ReflectionCompletionRecord[]): Promise<string> {
  const root = await mkdtemp(join(tmpdir(), "reflection-health-cache-"))
  roots.push(root)
  for (const record of records) await writeCompletionRecord(root, record)
  return root
}

test("#given records already read #when one run finishes #then only its record is read", async () => {
  // given
  const root = await completions(failed(1), failed(2))
  await readReflectionHealth(root, { now })
  await writeCompletionRecord(root, failed(3))
  const reads = spyOn(memoryFs, "readFile")
  try {
    // when
    const health = await readReflectionHealth(root, { now })

    // then
    expect(reads.mock.calls.map(([path]) => String(path))).toEqual([join(root, "reflection-run-3.json")])
    expect(health.streak).toBe(3)
  } finally {
    reads.mockRestore()
  }
})

test("#given a pending record already read #when its delivery is consumed #then the rewritten record is seen", async () => {
  // given
  const root = await completions(failed(1, "pending"))
  expect((await readReflectionHealth(root, { now })).pendingCount).toBe(1)

  // when
  await writeCompletionRecord(root, failed(1, "consumed"))

  // then
  expect((await readReflectionHealth(root, { now })).pendingCount).toBe(0)
})

test("#given records already read #when retention removes one #then it no longer counts", async () => {
  // given
  const root = await completions(failed(1), failed(2))
  expect((await readReflectionHealth(root, { now })).streak).toBe(2)

  // when
  await rm(join(root, "reflection-run-1.json"))

  // then
  expect((await readReflectionHealth(root, { now })).streak).toBe(1)
})
