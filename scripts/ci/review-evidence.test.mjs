import assert from "node:assert/strict"
import test from "node:test"

import { evaluateModels } from "./review-evidence.mjs"

test("#given a slow first model #when later models finish #then two slots refill and results retain manifest order", async () => {
  const first = Promise.withResolvers()
  const last = Promise.withResolvers()
  const started = []
  const statuses = ["pass", "skipped", "violation", "error", "pass"]
  const results = evaluateModels(statuses, async (status, index) => {
    started.push(index)
    if (index === 0) await first.promise
    if (index === statuses.length - 1) last.resolve()
    return { index, status }
  })

  assert.deepEqual(started, [0, 1])
  await last.promise
  assert.deepEqual(started, [0, 1, 2, 3, 4])
  first.resolve()
  assert.deepEqual(
    await results,
    statuses.map((status, index) => ({ index, status })),
  )
})

test("#given an empty manifest #when checking models #then no evaluation starts", async () => {
  assert.deepEqual(await evaluateModels([], () => assert.fail("unexpected model")), [])
})
