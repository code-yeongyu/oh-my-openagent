import { expect, test } from "bun:test"

import { CycleLog, IDLE_LOG_EVERY } from "./cycle-log"
import type { CycleReport } from "./engine-types"

const idle: CycleReport = { applied: 0, refused: 0, rejectedItems: 0, pushed: false, snapshot: null, held: [] }

test("#given a long idle run #when a cycle moves something in between #then the first and every IDLE_LOG_EVERY-th idle cycle is logged, counted anew", () => {
  const lines: string[] = []
  const log = new CycleLog((line) => lines.push(line))
  const run = (cycles: number) => {
    for (let cycle = 0; cycle < cycles; cycle += 1) log.completed(idle)
  }
  run(IDLE_LOG_EVERY * 2 + 1)
  log.completed({ ...idle, applied: 1 })
  run(2)
  expect(lines).toEqual([
    "sync.cycle idle cycles=1 held=0",
    `sync.cycle idle cycles=${IDLE_LOG_EVERY} held=0`,
    `sync.cycle idle cycles=${IDLE_LOG_EVERY * 2} held=0`,
    "sync.cycle applied=1 pushed=0 refused=0 rejected=0 held=0",
    "sync.cycle idle cycles=1 held=0",
  ])
})
