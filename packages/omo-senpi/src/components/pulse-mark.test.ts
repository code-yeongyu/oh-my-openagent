import { beforeAll, describe, expect, it } from "bun:test"
import { rgbColor } from "@earendil-works/pi-tui"
import { loadPiTui } from "@oh-my-opencode/senpi-task"

import { type PulseTheme, pulseMark } from "./pulse-mark"

beforeAll(async () => {
  await loadPiTui()
})

describe("pulseMark", () => {
  it("#given repaints every millisecond #when the mark pulses #then its brightness changes at most 15 times a second", () => {
    const theme: PulseTheme = {
      colors: { accent: rgbColor(0, 0, 200), muted: rgbColor(100, 100, 100), selectedBg: rgbColor(0, 0, 0) },
      fg: (_color, text) => text,
      style: (text, { fg }) => `${text}${JSON.stringify(fg)}`,
    }
    const seconds = 10
    let changes = 0
    let previous = pulseMark(0, theme, "accent")
    for (let now = 1; now <= seconds * 1_000; now += 1) {
      const mark = pulseMark(now, theme, "accent")
      if (mark !== previous) changes += 1
      previous = mark
    }

    expect(changes).toBeGreaterThan(0)
    expect(changes).toBeLessThanOrEqual(15 * seconds)
  })
})
