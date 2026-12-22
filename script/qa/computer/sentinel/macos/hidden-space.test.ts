import { describe, expect, test } from "bun:test"

import { cleanRun } from "../summary-fixture.ts"
import type { SentinelEvent } from "../summary.ts"
import { hiddenSpaceControl } from "./hidden-space.ts"
import type { ControlLine } from "./helper.ts"

const switched: SentinelEvent = { t: 2_000, kind: "space", via: "notification", value: "space-2" }
const planted = { ctl: "planted", plant: "hidden-space", origin: "1", final: "2", displayAsleep: true }

/** A planter that answers `hidden-space` with `reply`, and a recorder that saw `events`. */
function rig(reply: ControlLine, events: readonly SentinelEvent[]) {
  const journal: string[] = []
  const waiting: ((line: ControlLine) => void)[] = []
  const session = {
    planter: {
      next: (match: (line: ControlLine) => boolean) =>
        new Promise<ControlLine>((resolve) => waiting.push((line) => match(line) && resolve(line))),
      send: (command: string) => {
        journal.push(command)
        for (const line of [reply, { ctl: "restored", plant: "hidden-space" }]) for (const see of waiting) see(line)
      },
    },
    segment: async (act: () => Promise<void>) => {
      await act()
      return [...events]
    },
  }
  const display = {
    sleep: async () => void journal.push("sleep"),
    wake: async () => void journal.push("wake"),
  }
  return { journal, control: () => hiddenSpaceControl(session, 0, display) }
}

describe("the hidden-display Space control", () => {
  test("changes Space while the display sleeps, wakes it, and carries the sentinel's own verdict", async () => {
    const seen = rig(planted, cleanRun([switched]))
    const facts = { displayVisible: false, originSpace: "1", finalSpace: "2" }
    expect(await seen.control()).toEqual({ ...facts, reportedPass: false })
    expect(seen.journal).toEqual(["sleep", "hidden-space", "wake"])
    expect(await rig(planted, cleanRun()).control()).toEqual({ ...facts, reportedPass: true })
  })

  test("a display that woke, or did not say, counts as visible", async () => {
    for (const displayAsleep of [false, undefined])
      expect(await rig({ ...planted, displayAsleep }, cleanRun([switched])).control()).toMatchObject({
        displayVisible: true,
      })
  })

  test("a Space change that could not be made is no control, and the display is woken all the same", async () => {
    const failed = rig({ ctl: "plant_failed", plant: "hidden-space", detail: "one Space" }, cleanRun())
    expect(await failed.control()).toBeUndefined()
    expect(failed.journal.at(-1)).toBe("wake")
  })
})
