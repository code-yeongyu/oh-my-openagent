// Keyword glow for the TUI (Claude-Code-style keyword highlighting, ported
// honestly): the host prompt textarea cannot be restyled by plugins on
// 2.5.1 (no draft-read surface, no session_prompt slot in the v2 SlotMap),
// so glow manifests on surfaces we own — composer-top strip, footer status
// badge, sidebar title — driven post-submit from the latest user message.
// While-typing draft glow has no documented host surface; keystroke-mirror
// bindings were tried and REMOVED (they interfered with typing).
//
// Matcher semantics mirror src/features/keyword-modes.ts: word boundaries,
// fenced-code stripping, quoted/negated suppression, priority order.

export type GlowMode = "mass-ulw" | "ultrawork" | "hyperplan" | "team" | "analyze" | "search"

export interface KeywordGlow {
  mode: GlowMode
  label: string
  color: string
}

export const GLOW_COLORS: Record<GlowMode, string> = {
  ultrawork: "#ff4fd8",
  "mass-ulw": "#b06cff",
  hyperplan: "#ff3860",
  team: "#5b8def",
  analyze: "#4ade80",
  search: "#38bdf8",
}

export const GLOW_LABELS: Record<GlowMode, string> = {
  ultrawork: "ULTRAWORK",
  "mass-ulw": "MASS-ULW",
  hyperplan: "HYPERPLAN",
  team: "TEAM",
  analyze: "ANALYZE",
  search: "SEARCH",
}

const GLOW_PRIORITY: readonly GlowMode[] = ["mass-ulw", "ultrawork", "hyperplan", "team", "analyze", "search"]

const MODE_SOURCES: Record<GlowMode, string> = {
  "mass-ulw": "mass[\\s-]*ulw",
  ultrawork: "ultrawork|ulw",
  hyperplan: "hyperplan",
  team: "team",
  analyze: "analy[sz]e",
  search: "search",
}

const NEGATION = /\b(no|not|never|without)\b|n't\b|\bdo\s+not\b|\bdoes\s+not\b|\bdid\s+not\b/i

function stripFenced(text: string): string {
  return text.replace(/```[\s\S]*?(?:```|$)|~~~[\s\S]*?(?:~~~|$)/g, (m) => " ".repeat(m.length))
}

function isSuppressed(clean: string, index: number): boolean {
  // inside paired quotes
  const before = clean.slice(0, index)
  const quoteCount = (before.match(/"/g) ?? []).length
  if (quoteCount % 2 === 1) return true
  const prev = clean[index - 1]
  if (prev === '"' || prev === "'" || prev === "`") return true
  const sentenceStart = Math.max(before.lastIndexOf("."), before.lastIndexOf("\n"))
  return NEGATION.test(before.slice(sentenceStart + 1))
}

export function detectGlowModes(text: unknown): GlowMode[] {
  if (typeof text !== "string" || text.length === 0) return []
  const clean = stripFenced(text)
  const found: GlowMode[] = []
  for (const mode of GLOW_PRIORITY) {
    const re = new RegExp(`\\b(?:${MODE_SOURCES[mode]})\\b`, "gi")
    for (const match of clean.matchAll(re)) {
      if (match.index === undefined || isSuppressed(clean, match.index)) continue
      found.push(mode)
      break
    }
  }
  return found
}

export function glowForMode(mode: GlowMode): KeywordGlow {
  return { mode, label: GLOW_LABELS[mode], color: GLOW_COLORS[mode] }
}

export function detectKeywordGlow(text: unknown): KeywordGlow | null {
  const modes = detectGlowModes(text)
  // mass-ulw contains "ulw": when both match, mass governs (priority order
  // already puts it first, so modes[0] is correct either way).
  return modes.length > 0 ? glowForMode(modes[0]!) : null
}

export function glowBadgeFor(text: unknown): string {
  const glow = detectKeywordGlow(text)
  return glow ? `[${glow.label}]` : ""
}

export interface GlowSpan { text: string; color?: string }

/** Claude-style segmentation: split text into plain vs keyword-glow spans. */
export function glowSpans(text: unknown): GlowSpan[] {
  if (typeof text !== "string" || text.length === 0) return []
  const clean = text
  const spans: GlowSpan[] = []
  let cursor = 0
  const hits: Array<{ start: number; end: number; glow: KeywordGlow }> = []
  for (const mode of GLOW_PRIORITY) {
    const re = new RegExp(`\\b(?:${MODE_SOURCES[mode]})\\b`, "gi")
    for (const match of clean.matchAll(re)) {
      if (match.index === undefined) continue
      const start = match.index
      const end = start + match[0].length
      if (hits.some((h) => start < h.end && end > h.start)) continue
      if (isSuppressed(stripFenced(clean), start)) continue
      hits.push({ start, end, glow: glowForMode(mode) })
    }
  }
  hits.sort((a, b) => a.start - b.start)
  for (const hit of hits) {
    if (hit.start > cursor) spans.push({ text: clean.slice(cursor, hit.start) })
    spans.push({ text: clean.slice(hit.start, hit.end), color: hit.glow.color })
    cursor = hit.end
  }
  if (cursor < clean.length) spans.push({ text: clean.slice(cursor) })
  return spans.length > 0 ? spans : [{ text }]
}

/** Shared glow state: text in, glow out. Plain-value fallback when no Solid runtime. */
export interface GlowTracker {
  get(): KeywordGlow | null
  getText(): string
  observeText(text: unknown): void
  clear(): void
  dispose(): void
}

export function createGlowTracker(): GlowTracker {
  let disposed = false
  let textValue = ""
  return {
    get(): KeywordGlow | null {
      return detectKeywordGlow(textValue)
    },
    getText(): string {
      return textValue
    },
    observeText(text: unknown): void {
      if (disposed || typeof text !== "string") return
      textValue = text
    },
    clear(): void {
      textValue = ""
    },
    dispose(): void {
      disposed = true
    },
  }
}
