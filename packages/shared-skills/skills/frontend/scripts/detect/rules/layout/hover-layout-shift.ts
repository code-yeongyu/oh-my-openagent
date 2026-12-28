import { shortSnippet, styleOf } from "../../core/page"
import type { PageHit, PageRule } from "../../rule"
import type { ElementSnapshot, PageSnapshot } from "../../types"
import { cssCandidates, matchesSelector } from "../decoration/support/css-candidates"
import { painted } from "./support/geometry"

const TOLERANCE_PX = 0.5

const BORDER_SHORTHAND_WIDTH = /(?:^|\s)(thin|medium|thick|\d*\.?\d+(?:px|rem|em)|0)(?=\s|$)/i

const TAILWIND_BORDER_WIDTHS: Readonly<Record<string, number>> = {
  border: 1,
  "border-0": 0,
  "border-2": 2,
  "border-4": 4,
  "border-8": 8,
}

const TAILWIND_FONT_WEIGHTS: Readonly<Record<string, number>> = {
  "font-thin": 100,
  "font-extralight": 200,
  "font-light": 300,
  "font-normal": 400,
  "font-medium": 500,
  "font-semibold": 600,
  "font-bold": 700,
  "font-extrabold": 800,
  "font-black": 900,
}

const TAILWIND_FONT_SIZES: Readonly<Record<string, number>> = {
  "text-xs": 12,
  "text-sm": 14,
  "text-base": 16,
  "text-lg": 18,
  "text-xl": 20,
  "text-2xl": 24,
  "text-3xl": 30,
  "text-4xl": 36,
}

const TAILWIND_TRACKING: Readonly<Record<string, number>> = {
  "tracking-tighter": -0.05,
  "tracking-tight": -0.025,
  "tracking-normal": 0,
  "tracking-wide": 0.025,
  "tracking-wider": 0.05,
  "tracking-widest": 0.1,
}

function isInteractiveControl(el: ElementSnapshot): boolean {
  if (el.tag === "button" || el.tag === "select" || el.tag === "textarea" || el.tag === "summary") return true
  if (el.tag === "a" && el.attributes["href"] !== undefined) return true
  if (el.tag === "input" && (el.attributes["type"] ?? "").toLowerCase() !== "hidden") return true
  if ((el.attributes["role"] ?? "").toLowerCase() === "button") return true
  const tabindex = el.attributes["tabindex"]
  if (tabindex !== undefined && !tabindex.trim().startsWith("-")) return true
  return false
}

function parseLengthPx(raw: string, fontSizePx: number): number | null {
  const trimmed = raw
    .trim()
    .replace(/\s*!important\s*$/i, "")
    .toLowerCase()
  if (trimmed === "0" || trimmed === "none" || trimmed === "normal") return 0
  if (trimmed === "thin") return 1
  if (trimmed === "medium") return 3
  if (trimmed === "thick") return 5
  const m = /^(-?\d*\.?\d+)(px|rem|em)$/.exec(trimmed)
  if (!m) return null
  const value = Number(m[1])
  if (Number.isNaN(value)) return null
  if (m[2] === "px") return value
  if (m[2] === "rem") return value * 16
  return value * fontSizePx
}

function parseQuadPx(raw: string, fontSizePx: number): readonly [number, number, number, number] | null {
  const parts = raw
    .trim()
    .replace(/\s*!important\s*$/i, "")
    .split(/\s+/)
    .filter(Boolean)
  if (parts.length < 1 || parts.length > 4) return null
  const nums: number[] = []
  for (const part of parts) {
    const parsed = parseLengthPx(part, fontSizePx)
    if (parsed === null) return null
    nums.push(parsed)
  }
  const [a, b, c, d] = nums
  if (a === undefined) return null
  if (b === undefined) return [a, a, a, a]
  if (c === undefined) return [a, b, a, b]
  if (d === undefined) return [a, b, c, b]
  return [a, b, c, d]
}

function parseBorderWidthPx(prop: string, raw: string, fontSizePx: number): number | null {
  const cleaned = raw
    .trim()
    .replace(/\s*!important\s*$/i, "")
    .toLowerCase()
  if (cleaned === "none" || cleaned === "0") return 0
  if (prop.endsWith("-width")) return parseLengthPx(cleaned, fontSizePx)
  if (/\b(?:none|hidden)\b/.test(cleaned)) return 0
  const m = BORDER_SHORTHAND_WIDTH.exec(cleaned)
  if (m?.[1]) return parseLengthPx(m[1], fontSizePx)
  if (/\b(?:solid|dashed|dotted|double|groove|ridge|inset|outset)\b/.test(cleaned)) return 3
  return null
}

function parseWeight(raw: string): number | null {
  const cleaned = raw
    .trim()
    .replace(/\s*!important\s*$/i, "")
    .toLowerCase()
  if (cleaned === "normal") return 400
  if (cleaned === "bold") return 700
  const n = Number(cleaned)
  return Number.isFinite(n) && n > 0 ? n : null
}

function computedPx(el: ElementSnapshot, prop: string): number {
  const raw = styleOf(el, prop).trim().toLowerCase()
  if (raw === "" || raw === "normal" || raw === "none" || raw === "auto") return 0
  const n = Number.parseFloat(raw)
  return Number.isFinite(n) ? n : 0
}

function inspectDeclarations(el: ElementSnapshot, decls: Readonly<Record<string, string>>): string | null {
  const fontSize = computedPx(el, "font-size") || 16
  const restBorders = {
    top: computedPx(el, "border-top-width"),
    right: computedPx(el, "border-right-width"),
    bottom: computedPx(el, "border-bottom-width"),
    left: computedPx(el, "border-left-width"),
  }

  for (const [prop, raw] of Object.entries(decls)) {
    const borderSideMatch = /^border-(top|right|bottom|left)(?:-width)?$/.exec(prop)
    if (prop === "border" || prop === "border-width") {
      const next = prop === "border-width" ? parseQuadPx(raw, fontSize) : null
      if (next) {
        const rest = [restBorders.top, restBorders.right, restBorders.bottom, restBorders.left]
        for (let i = 0; i < 4; i++) {
          const nextVal = next[i] ?? 0
          const restVal = rest[i] ?? 0
          if (Math.abs(nextVal - restVal) > TOLERANCE_PX) {
            return `border width changes from ${restVal}px to ${nextVal}px`
          }
        }
      } else {
        const w = parseBorderWidthPx(prop, raw, fontSize)
        if (w !== null) {
          const rest = [restBorders.top, restBorders.right, restBorders.bottom, restBorders.left]
          const changed = rest.find((r) => Math.abs(w - r) > TOLERANCE_PX)
          if (changed !== undefined) return `border width changes from ${changed}px to ${w}px`
        }
      }
    } else if (borderSideMatch?.[1]) {
      const side = borderSideMatch[1] as keyof typeof restBorders
      const w = parseBorderWidthPx(prop, raw, fontSize)
      if (w !== null && Math.abs(w - restBorders[side]) > TOLERANCE_PX) {
        return `border-${side}-width changes from ${restBorders[side]}px to ${w}px`
      }
    } else if (prop === "padding") {
      const next = parseQuadPx(raw, fontSize)
      if (next) {
        const rest = [
          computedPx(el, "padding-top"),
          computedPx(el, "padding-right"),
          computedPx(el, "padding-bottom"),
          computedPx(el, "padding-left"),
        ]
        const idx = rest.findIndex((r, i) => Math.abs((next[i] ?? 0) - r) > TOLERANCE_PX)
        if (idx >= 0) return `padding changes from ${rest[idx]}px to ${next[idx]}px`
      }
    } else if (/^padding-(top|right|bottom|left)$/.test(prop)) {
      const next = parseLengthPx(raw, fontSize)
      const rest = computedPx(el, prop)
      if (next !== null && Math.abs(next - rest) > TOLERANCE_PX) {
        return `${prop} changes from ${rest}px to ${next}px`
      }
    } else if (prop === "padding-inline" || prop === "padding-block") {
      const next = parseQuadPx(raw, fontSize)
      if (next) {
        const [first, second] =
          prop === "padding-inline"
            ? [computedPx(el, "padding-left"), computedPx(el, "padding-right")]
            : [computedPx(el, "padding-top"), computedPx(el, "padding-bottom")]
        if (Math.abs(next[0] - first) > TOLERANCE_PX || Math.abs(next[1] - second) > TOLERANCE_PX) {
          return `${prop} changes on interaction`
        }
      }
    } else if (prop === "margin") {
      const next = parseQuadPx(raw, fontSize)
      if (next) {
        const rest = [
          computedPx(el, "margin-top"),
          computedPx(el, "margin-right"),
          computedPx(el, "margin-bottom"),
          computedPx(el, "margin-left"),
        ]
        const idx = rest.findIndex((r, i) => Math.abs((next[i] ?? 0) - r) > TOLERANCE_PX)
        if (idx >= 0) return `margin changes from ${rest[idx]}px to ${next[idx]}px`
      }
    } else if (/^margin-(top|right|bottom|left)$/.test(prop)) {
      const next = parseLengthPx(raw, fontSize)
      const rest = computedPx(el, prop)
      if (next !== null && Math.abs(next - rest) > TOLERANCE_PX) {
        return `${prop} changes from ${rest}px to ${next}px`
      }
    } else if (prop === "font-weight") {
      const next = parseWeight(raw)
      const rest = parseWeight(styleOf(el, "font-weight")) ?? 400
      if (next !== null && Math.abs(next - rest) >= 50) {
        return `font-weight changes from ${rest} to ${next}`
      }
    } else if (prop === "font-size") {
      const next = parseLengthPx(raw, fontSize)
      if (next !== null && Math.abs(next - fontSize) > TOLERANCE_PX) {
        return `font-size changes from ${fontSize}px to ${next}px`
      }
    } else if (prop === "letter-spacing") {
      const next = parseLengthPx(raw, fontSize)
      const rest = computedPx(el, "letter-spacing")
      if (next !== null && Math.abs(next - rest) > TOLERANCE_PX) {
        return `letter-spacing changes from ${rest}px to ${next}px`
      }
    }
  }
  return null
}

function inspectTailwindClasses(el: ElementSnapshot): { readonly state: string; readonly cause: string } | null {
  const classes = (el.attributes["class"] ?? "").split(/\s+/).filter(Boolean)
  const fontSize = computedPx(el, "font-size") || 16
  for (const token of classes) {
    const m = /^(hover|focus|focus-visible):(.+)$/.exec(token)
    const util = m?.[2]
    if (!m || !util) continue
    const state = m[1] === "hover" ? "Hovering" : "Focusing"
    const twBorderWidth = TAILWIND_BORDER_WIDTHS[util]
    if (twBorderWidth !== undefined) {
      const rest = computedPx(el, "border-top-width")
      if (Math.abs(twBorderWidth - rest) > TOLERANCE_PX) {
        return { state, cause: `${token} changes border width from ${rest}px to ${twBorderWidth}px` }
      }
    }
    const sideBorder = /^border-[trblxyse](?:-(\d+))?$/.exec(util)
    if (sideBorder) {
      const next = sideBorder[1] ? Number(sideBorder[1]) : 1
      const rest = computedPx(el, "border-top-width")
      if (Math.abs(next - rest) > TOLERANCE_PX) {
        return { state, cause: `${token} changes border width` }
      }
    }
    const pad = /^(p|px|py|pt|pr|pb|pl)-(\d+(?:\.\d+)?)$/.exec(util)
    if (pad) {
      const next = Number(pad[2]) * 4
      const rest =
        pad[1] === "px" || pad[1] === "pl"
          ? computedPx(el, "padding-left")
          : pad[1] === "pr"
            ? computedPx(el, "padding-right")
            : pad[1] === "pb"
              ? computedPx(el, "padding-bottom")
              : computedPx(el, "padding-top")
      if (Math.abs(next - rest) > TOLERANCE_PX) {
        return { state, cause: `${token} changes padding from ${rest}px to ${next}px` }
      }
    }
    const margin = /^(-?)(m|mx|my|mt|mr|mb|ml)-(\d+(?:\.\d+)?)$/.exec(util)
    if (margin) {
      const next = (margin[1] === "-" ? -1 : 1) * Number(margin[3]) * 4
      const rest =
        margin[2] === "mx" || margin[2] === "ml"
          ? computedPx(el, "margin-left")
          : margin[2] === "mr"
            ? computedPx(el, "margin-right")
            : margin[2] === "mb"
              ? computedPx(el, "margin-bottom")
              : computedPx(el, "margin-top")
      if (Math.abs(next - rest) > TOLERANCE_PX) {
        return { state, cause: `${token} changes margin from ${rest}px to ${next}px` }
      }
    }
    const twWeight = TAILWIND_FONT_WEIGHTS[util]
    if (twWeight !== undefined) {
      const rest = parseWeight(styleOf(el, "font-weight")) ?? 400
      if (Math.abs(twWeight - rest) >= 50) {
        return { state, cause: `${token} changes font-weight from ${rest} to ${twWeight}` }
      }
    }
    const twSize = TAILWIND_FONT_SIZES[util]
    if (twSize !== undefined && Math.abs(twSize - fontSize) > TOLERANCE_PX) {
      return { state, cause: `${token} changes font-size from ${fontSize}px to ${twSize}px` }
    }
    const twTracking = TAILWIND_TRACKING[util]
    if (twTracking !== undefined) {
      const next = twTracking * fontSize
      const rest = computedPx(el, "letter-spacing")
      if (Math.abs(next - rest) > TOLERANCE_PX) {
        return { state, cause: `${token} changes letter-spacing` }
      }
    }
  }
  return null
}

function stateRules(snapshot: PageSnapshot): readonly {
  readonly state: string
  readonly baseSelector: string
  readonly decls: Readonly<Record<string, string>>
}[] {
  const out: {
    readonly state: string
    readonly baseSelector: string
    readonly decls: Readonly<Record<string, string>>
  }[] = []
  for (const [selector, decls] of cssCandidates(snapshot)) {
    if (/::?(?:before|after)\b/.test(selector)) continue
    const stateMatch = /:(hover|focus-visible|focus)\b/.exec(selector)
    if (!stateMatch) continue
    const baseSelector = selector.replace(/:(?:hover|focus-visible|focus|active)\b/g, "").trim()
    if (!baseSelector) continue
    const state = stateMatch[1] === "hover" ? "Hovering" : "Focusing"
    out.push({ state, baseSelector, decls })
  }
  return out
}

export const hoverLayoutShift: PageRule = {
  meta: {
    id: "hover-layout-shift",
    name: "Layout shifts on hover or focus",
    category: "quality",
    severity: "warning",
    engine: "page",
    description:
      "Hovering or focusing a control changes layout geometry (border width, padding, margin, font weight, font size, or letter spacing) instead of paint or transform.",
    fixHint:
      "Keep every interactive state the same size as rest; reserve border width with transparent at rest or change color, shadow, outline, or transform instead.",
  },
  check: ({ snapshot }) => {
    const rules = stateRules(snapshot)
    const hits: PageHit[] = []
    for (const el of snapshot.elements) {
      if (!isInteractiveControl(el) || !painted(snapshot, el)) continue
      let found: { readonly state: string; readonly cause: string } | null = null
      for (const rule of rules) {
        if (!matchesSelector(snapshot, el, rule.baseSelector)) continue
        const cause = inspectDeclarations(el, rule.decls)
        if (cause) {
          found = { state: rule.state, cause }
          break
        }
      }
      if (!found) found = inspectTailwindClasses(el)
      if (!found) continue
      const label = el.text || el.attributes["aria-label"] || el.selector
      hits.push({
        element: el,
        message: `${found.state} "${label.slice(0, 40)}" shifts layout: ${found.cause}.`,
        snippet: shortSnippet(el),
      })
    }
    return hits
  },
}
