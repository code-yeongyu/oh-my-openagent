import { afterEach, expect, test } from "bun:test"

import { IDLE_LOG_EVERY } from "./cycle-log"
import { type Device, GIT_TEST_TIMEOUT, makeDevice } from "./engine-harness.test-support"
import { FakeSyncServer } from "./fake-server.test-support"

const devices: Device[] = []
afterEach(async () => {
  for (const d of devices.splice(0)) await d.dispose()
})

test(
  "#given two devices #when cycles push, apply, then idle #then each moving cycle logs its counts, an idle run logs its first and every IDLE_LOG_EVERY-th cycle, and no line names a key or content (#13740)",
  async () => {
    const server = new FakeSyncServer()
    const lines: string[] = []
    const log = (line: string) => lines.push(line)
    const a = await makeDevice(server, "a", undefined, { log })
    const b = await makeDevice(server, "b", undefined, { log: (line) => lines.push(`b:${line}`) })
    devices.push(a, b)
    const cycleLines = (prefix = "") => lines.filter((line) => line.startsWith(`${prefix}sync.cycle`))

    await a.write("private-note.md", "secret body\n")
    await a.engine.runCycle()
    expect(cycleLines()).toEqual(["sync.cycle applied=0 pushed=1 refused=0 rejected=0 held=0"])

    await b.engine.runCycle()
    expect(cycleLines("b:")).toEqual(["b:sync.cycle applied=1 pushed=0 refused=0 rejected=0 held=0"])

    for (let cycle = 0; cycle < IDLE_LOG_EVERY * 2; cycle += 1) await b.engine.runCycle()
    expect(cycleLines("b:")).toEqual([
      "b:sync.cycle applied=1 pushed=0 refused=0 rejected=0 held=0",
      "b:sync.cycle idle cycles=1 held=0",
      `b:sync.cycle idle cycles=${IDLE_LOG_EVERY} held=0`,
      `b:sync.cycle idle cycles=${IDLE_LOG_EVERY * 2} held=0`,
    ])
    for (const line of lines.filter((l) => l.includes("sync.cycle"))) {
      expect(line).not.toContain("private-note")
      expect(line).not.toContain("secret body")
    }
  },
  GIT_TEST_TIMEOUT,
)
