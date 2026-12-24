import type { Color } from "@earendil-works/pi-tui"
import { piTui } from "@oh-my-opencode/senpi-task"
import { LOADING_SPINNER_FRAME_MS } from "@oh-my-opencode/utils/loading-spinner"

const PULSE_MARK = "●"
const PULSE_PERIOD_MS = 1_660
const PULSE_MAX_FPS = 15
/** The brightness holds within one step, so a repaint for any other reason cannot exceed the frame-rate cap. */
const PULSE_STEP_MS = Math.max(LOADING_SPINNER_FRAME_MS, 1_000 / PULSE_MAX_FPS)
/** How far the mark fades toward the theme's quiet background at its dimmest; it never disappears. */
const PULSE_DEPTH = 0.75

/** The slice of senpi's theme a pulsing mark needs. */
export interface PulseTheme {
  readonly colors: Readonly<Record<"accent" | "muted" | "selectedBg", Color>>
  fg(color: "accent" | "warning" | "text" | "muted" | "dim", text: string): string
  style(text: string, style: { readonly fg: Color }): string
}

export function isPulseTheme(value: unknown): value is PulseTheme {
  if (typeof value !== "object" || value === null) return false
  const theme = value as Partial<PulseTheme>
  return (
    typeof theme.style === "function" &&
    typeof theme.fg === "function" &&
    typeof theme.colors === "object" &&
    theme.colors !== null
  )
}

/** A progress mark that keeps its shape and place and changes only in brightness, in step for every mark on screen. */
export function pulseMark(now: number, theme: PulseTheme, color: "accent" | "muted"): string {
  const steppedNow = Math.floor(now / PULSE_STEP_MS) * PULSE_STEP_MS
  const fade = (1 - Math.cos((steppedNow / PULSE_PERIOD_MS) * 2 * Math.PI)) / 2
  return theme.style(PULSE_MARK, {
    fg: piTui().mixColors(theme.colors[color], theme.colors.selectedBg, fade * PULSE_DEPTH, "srgb"),
  })
}
