import { describe, expect, test } from "bun:test"

import { createPanelBody } from "./body"
import type { PanelRow, PanelTheme } from "./types"

const noTheme = (): PanelTheme | undefined => undefined

const COLOURS: Record<string, string> = { accent: "\x1b[35m", muted: "\x1b[90m" }

/** Stands in for pi-tui's theme: colour arrives as escapes, which carry no printable width. */
function ansiTheme(): PanelTheme {
  return { fg: (color, text) => `${COLOURS[color] ?? ""}${text}\x1b[39m` }
}

function source(rows: readonly PanelRow[], seen?: number[]) {
  return {
    rows: (width: number) => {
      seen?.push(width)
      return rows
    },
  }
}

describe("createPanelBody", () => {
  test("#given rows shorter than the column #when rendered #then each line is padded to the full width", () => {
    // given
    const body = createPanelBody(source([{ text: "a" }, { text: "bb" }]), noTheme, () => false)

    // when
    const painted = body.render(5)

    // then
    expect(painted).toEqual(["a    ", "bb   "])
  })

  test("#given a coloured row and a theme #when rendered #then the theme paints it and padding still fits", () => {
    // given
    const body = createPanelBody(source([{ text: "USAGE", color: "accent" }]), ansiTheme, () => false)

    // when
    const painted = body.render(8)

    // then
    expect(painted).toEqual(["\x1b[35mUSAGE\x1b[39m   "])
  })

  test("#given row text with terminal controls #when rendered #then only the theme's SGR reaches the terminal", () => {
    // given: a git path or tool argument may carry ESC, BEL and newlines
    const hostile = "a\x1b]8;;https://x\x07b\nc\x1b[2J"
    const body = createPanelBody(source([{ text: hostile, color: "accent" }]), ansiTheme, () => false)

    // when
    const [line = ""] = body.render(22)

    // then
    expect(line).toBe("\x1b[35ma]8;;https://xb c[2J\x1b[39m  ")
  })

  test("#given a row without a colour #when rendered #then no escapes are added", () => {
    // given
    const body = createPanelBody(source([{ text: "plain" }]), ansiTheme, () => false)

    // when
    const painted = body.render(6)

    // then
    expect(painted).toEqual(["plain "])
  })

  test("#given a host that hands no theme #when rendered #then coloured rows fall back to plain text", () => {
    // given
    const body = createPanelBody(source([{ text: "USAGE", color: "accent" }]), noTheme, () => false)

    // when
    const painted = body.render(5)

    // then
    expect(painted).toEqual(["USAGE"])
  })

  test("#given a row wider than the column #when rendered #then it is cut to the column", () => {
    // given
    const body = createPanelBody(source([{ text: "abcdefghij" }]), noTheme, () => false)

    // when
    const painted = body.render(5)

    // then
    expect(painted).toEqual(["abcd\u2026"])
  })

  test("#given the layout reports no width #when rendered #then the source is asked for zero", () => {
    // given
    const widths: number[] = []
    const body = createPanelBody(source([], widths), noTheme, () => false)

    // when
    const painted = body.render(-4)

    // then
    expect(painted).toEqual([])
    expect(widths).toEqual([0])
  })

  test("#given a body taller than the screen #when rendered #then the sticky rows survive at the bottom", () => {
    // given
    const descriptor = Object.getOwnPropertyDescriptor(process.stdout, "rows")
    Object.defineProperty(process.stdout, "rows", { configurable: true, value: 4 })
    try {
      const rows = [
        { text: "a" },
        { text: "b" },
        { text: "c" },
        { text: "x", sticky: true },
        { text: "y", sticky: true },
      ]
      const body = createPanelBody(source(rows), noTheme, () => false)

      // when
      const painted = body.render(5)

      // then the sticky rows survive, the dropped row leaves a scrollbar track, and the thumb
      // sits at the bottom because the viewport follows the end
      expect(painted).toEqual(["b   │", "c   █", "x   █", "y   █"])
    } finally {
      if (descriptor === undefined) delete (process.stdout as { rows?: number }).rows
      else Object.defineProperty(process.stdout, "rows", descriptor)
    }
  })

  test("#given a row with an action #when clicks are on #then the whole line is one hyperlink", () => {
    // given
    const rows = [{ text: "M a.ts", action: { kind: "file", path: "src/a.ts" } } as const]
    const body = createPanelBody(source([...rows]), noTheme, () => true)

    // when
    const [line] = body.render(10)

    // then
    expect(line?.startsWith("\u001b]8;;omo-panel:file/src%2Fa.ts\u0007")).toBe(true)
    expect(line?.endsWith("\u001b]8;;\u0007")).toBe(true)
    // The link is applied after the width math, so the painted text is still exactly the column.
    expect(line?.replace(/\u001b\]8;;[^\u0007]*\u0007/g, "")).toBe("M a.ts    ")
  })

  test("#given clicks are off #when rendered #then the row is painted plain", () => {
    // given
    const body = createPanelBody(
      source([{ text: "M a.ts", action: { kind: "file", path: "src/a.ts" } }]),
      noTheme,
      () => false,
    )

    // when / then
    expect(body.render(10)[0]).toBe("M a.ts    ")
  })

  test("#given a row carrying no action #when clicks are on #then it stays plain", () => {
    // given a heading is not a link
    const body = createPanelBody(source([{ text: "Files" }]), noTheme, () => true)

    // when / then
    expect(body.render(10)[0]).toBe("Files     ")
  })
})
