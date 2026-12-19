import type { SourceHit, SourceRule } from "../../rule"
import { cssScopes, declarations, selectorHost, selectorMatches } from "./support/css-scopes"
import { tagAt } from "./support/markup-scope"
import { lineCheck, sourceExtensions, sourceHit, sourcePasses } from "./support/source-text"

const LAYOUT_PROPS = new Set([
  "padding",
  "padding-top",
  "padding-right",
  "padding-bottom",
  "padding-left",
  "padding-inline",
  "padding-block",
  "margin",
  "margin-top",
  "margin-right",
  "margin-bottom",
  "margin-left",
  "margin-inline",
  "margin-block",
  "font-weight",
  "font-size",
  "letter-spacing",
])

const BORDER_WIDTH_RE = /^border(?:-(?:top|right|bottom|left))?(?:-width)?$/

function extractBorderWidth(prop: string, value: string): string | null {
  const cleaned = value.trim().toLowerCase()
  if (cleaned === "none" || cleaned === "0") return "0px"
  if (prop.endsWith("-width")) return cleaned
  const m = /(?:^|\s)(thin|medium|thick|\d*\.?\d+(?:px|rem|em)|0)(?=\s|$)/i.exec(cleaned)
  return m?.[1]?.toLowerCase() ?? null
}

function baseHasSameBorderWidth(
  scopes: ReturnType<typeof cssScopes>,
  host: string,
  prop: string,
  width: string,
): boolean {
  for (const s of scopes) {
    const sHost = selectorHost(s)
    if (/:(?:hover|focus-visible|focus)\b/.test(sHost)) continue
    if (!selectorMatches(sHost, host)) continue
    const baseDecls = declarations(s.body)
    const candidates =
      prop === "border" || prop === "border-width" ? ["border", "border-width"] : [prop, "border", "border-width"]
    for (const key of candidates) {
      const val = baseDecls.get(key)
      if (val && extractBorderWidth(key, val) === width) return true
    }
  }
  return false
}

const tailwindCheck = lineCheck(
  [
    /(?<![\w:-])(?:hover|focus|focus-visible):(border(?:-[trblxyse])?(?:-(?:0|2|4|8))?|(?:p|px|py|pt|pr|pb|pl|m|mx|my|mt|mr|mb|ml)-\d+(?:\.\d+)?|font-(?:thin|extralight|light|normal|medium|semibold|bold|extrabold|black)|text-(?:xs|sm|base|lg|xl|2xl|3xl|4xl)|tracking-(?:tighter|tight|normal|wide|wider|widest))(?![\w-])/g,
  ],
  ({ match, line }) => {
    const token = match[0]
    const util = match[1] ?? ""
    const tag = tagAt(line, match.index ?? 0)
    if (/^border(?:-[trblxyse])?(?:-(?:0|2|4|8))?$/.test(util)) {
      if (new RegExp(`(?<![:\\w-])${util.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}(?![\\w-])`).test(tag)) {
        return null
      }
    }
    return `${token} changes layout geometry on hover/focus`
  },
)

export const hoverLayoutShift: SourceRule = {
  meta: {
    id: "hover-layout-shift",
    name: "Layout shifts on hover or focus",
    category: "quality",
    severity: "warning",
    engine: "source",
    description:
      "Hovering or focusing a control changes layout geometry (border width, padding, margin, font weight, font size, or letter spacing) instead of paint or transform.",
    fixHint:
      "Keep every interactive state the same size as rest; reserve border width with transparent at rest or change color, shadow, outline, or transform instead.",
  },
  extensions: sourceExtensions,
  check: (context) => {
    const hits: SourceHit[] = [...tailwindCheck(context)]
    for (const pass of sourcePasses(context)) {
      if (!pass.css) continue
      const scopes = cssScopes(pass.text, pass.sass)
      for (const scope of scopes) {
        const host = selectorHost(scope)
        if (/::?(?:before|after)\b/.test(host)) continue
        if (!/:(?:hover|focus-visible|focus)\b/.test(host)) continue
        const decls = declarations(scope.body)
        for (const [rawProp, value] of decls) {
          const prop = rawProp.toLowerCase()
          if (LAYOUT_PROPS.has(prop)) {
            hits.push(
              sourceHit(
                context.file.text,
                pass.offset + scope.start,
                `${host} mutates ${prop} on hover/focus`,
                `${prop}: ${value}`,
              ),
            )
            break
          }
          if (BORDER_WIDTH_RE.test(prop)) {
            const width = extractBorderWidth(prop, value)
            if (width && !baseHasSameBorderWidth(scopes, host, prop, width)) {
              hits.push(
                sourceHit(
                  context.file.text,
                  pass.offset + scope.start,
                  `${host} changes ${prop} (${width}) without matching width at rest`,
                  `${prop}: ${value}`,
                ),
              )
              break
            }
          }
        }
      }
    }
    return hits
  },
}
