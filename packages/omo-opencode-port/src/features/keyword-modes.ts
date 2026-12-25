import { defineFeature, type MicroFeature } from "../kernel/micro-feature.ts"
import { existsSync, readFileSync } from "node:fs"
import { dirname, join } from "node:path"
import { fileURLToPath } from "node:url"
import { loadUltraworkPrompt as defaultLoadUltraworkPrompt } from "../prompts/ultrawork-prompts.ts"

export type KeywordMode = "ultrawork" | "mass-ulw" | "search" | "analyze" | "team" | "hyperplan"

export interface KeywordModesDeps {
  /** Ultrawork prompt loader; defaults to the staged/repo asset loader. Throws when assets are missing. */
  loadUltraworkPrompt?: () => string
}
const MODE_PROMPTS: Record<Exclude<KeywordMode, "ultrawork" | "mass-ulw">, string> = {
  search: "[search-mode] Search broadly before answering. Gather primary sources and cite file paths, URLs, or other concrete evidence for every claim.",
  analyze: "[analyze-mode] Analyze deeply before answering. Break the problem into parts, weigh evidence and trade-offs, and state findings with supporting evidence.",
  team: "[team-mode] Team mode: coordinate parallel lanes, delegate independent work, and synthesize the lanes into one verified result.",
  hyperplan: "[hyperplan-mode] Hyperplan mode: stress-test the plan adversarially, surface weak assumptions and blind spots, then produce a defensible plan.",
}
const KEYWORDS: Array<{ mode: KeywordMode; source: string }> = [
  { mode: "mass-ulw", source: "mass[\\s-]*ulw" },
  { mode: "ultrawork", source: "ultrawork|ulw" },
  { mode: "search", source: "search" },
  { mode: "analyze", source: "analy[sz]e" },
  { mode: "team", source: "team" },
  { mode: "hyperplan", source: "hyperplan" },
]
const NEGATION = /\b(no|not|never|without)\b|n't\b|\bdo\s+not\b|\bdoes\s+not\b|\bdid\s+not\b/i
const TOOL_KEYS = ["tool", "toolID", "toolId", "toolName", "tool_name"]
const AGENT_KEYS = ["agent", "agentID", "agentId", "agent_id"]
const PATH_KEYS = ["filePath", "filepath", "file_path", "path", "filename", "file"]

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value)
}
function stringValue(record: Record<string, unknown>, key: string): string | undefined {
  const value = record[key]
  return typeof value === "string" && value.length > 0 ? value : undefined
}
function stripFenced(text: string): string {
  const blank = (match: string): string => match.replace(/[^\n]/g, " ")
  return text.replace(/```[\s\S]*?(?:```|$)|~~~[\s\S]*?(?:~~~|$)/g, blank)
}
function inQuotedSpan(text: string, index: number): boolean {
  const pairs: Array<[string, string]> = [[`"`, `"`], ["“", "”"], ["«", "»"]]
  for (const [open, close] of pairs) {
    let from = 0
    for (;;) {
      const start = text.indexOf(open, from)
      if (start < 0) break
      const end = text.indexOf(close, start + open.length)
      if (end < 0) break
      if (index > start && index < end) return true
      from = end + close.length
    }
  }
  return false
}
function isSuppressed(text: string, index: number): boolean {
  if (inQuotedSpan(text, index)) return true
  let i = index - 1
  while (i >= 0 && /\s/.test(text[i] ?? "")) i -= 1
  const prev = i >= 0 ? (text[i] ?? "") : ""
  if (prev === '"' || prev === "'" || prev === "“" || prev === "‘" || prev === "`") return true
  const bounds = [text.lastIndexOf("\n", index - 1), text.lastIndexOf(".", index - 1), text.lastIndexOf("!", index - 1), text.lastIndexOf("?", index - 1)]
  return NEGATION.test(text.slice(Math.max(...bounds) + 1, index))
}
const HERE_DIR = dirname(fileURLToPath(import.meta.url))

// Mass-ULW directive = staged senpi mass-ulw skill body (assets first, dev
// layouts covered). Throws when missing so the handler logs and skips much
// like the ultrawork loader — never a silent truncated substitute.
export function loadMassUlwDirective(): string {
  const candidates = [
    join(HERE_DIR, "../../assets/skills/mass-ulw/SKILL.md"),
    join(HERE_DIR, "../assets/skills/mass-ulw/SKILL.md"),
    join(HERE_DIR, "../../../omo-senpi/skills/mass-ulw/SKILL.md"),
    join(HERE_DIR, "../../../../omo-senpi/skills/mass-ulw/SKILL.md"),
  ]
  for (const candidate of candidates) {
    if (existsSync(candidate)) return readFileSync(candidate, "utf8")
  }
  throw new Error(`mass-ulw directive not found. Searched: ${candidates.join(", ")}. Run script/build-assets.ts to stage it.`)
}

export function detectKeywords(text: string): KeywordMode[] {
  const clean = stripFenced(text)
  const found: KeywordMode[] = []
  for (const { mode, source } of KEYWORDS) {
    for (const match of clean.matchAll(new RegExp(`\\b(?:${source})\\b`, "gi"))) {
      if (match.index === undefined || isSuppressed(clean, match.index)) continue
      found.push(mode)
      break
    }
  }
  return found
}
function extractUserTexts(args: unknown[]): { sessionID: string; texts: string[] } {
  const input = isRecord(args[0]) ? args[0] : {}
  const output = isRecord(args[1]) ? args[1] : {}
  const sessionID = stringValue(input, "sessionID") ?? stringValue(output, "sessionID") ?? ""
  const message = isRecord(output["message"]) ? output["message"] : isRecord(input["message"]) ? input["message"] : {}
  const role = stringValue(message, "role")
  if (role && role !== "user") return { sessionID, texts: [] }
  const rawParts = Array.isArray(message["parts"]) ? message["parts"] : Array.isArray(input["parts"]) ? input["parts"] : Array.isArray(output["parts"]) ? output["parts"] : []
  const texts: string[] = []
  for (const part of rawParts) {
    if (!isRecord(part)) continue
    if (part["synthetic"] === true) continue
    const text = stringValue(part, "text")
    const type = stringValue(part, "type")
    if (text && (!type || type === "text")) texts.push(text)
  }
  if (texts.length === 0) {
    const text = stringValue(message, "text") ?? stringValue(message, "content") ?? stringValue(input, "text")
    if (text) texts.push(text)
  }
  return { sessionID, texts }
}
function valueByKeys(record: Record<string, unknown>, keys: string[]): string | undefined {
  const byLower = new Map(Object.entries(record).map(([key, value]) => [key.toLowerCase(), value]))
  for (const key of keys) {
    const value = byLower.get(key.toLowerCase())
    if (typeof value === "string" && value.length > 0) return value
  }
  return undefined
}
// Mutable admitted-prompt parts array, in both host shapes:
// V1 chat.message output.message.parts (bridge also aliases output.parts to
// the same array), falling back to input-side parts when present.
function mutablePromptParts(args: unknown[]): Array<Record<string, unknown>> | undefined {
  const input = isRecord(args[0]) ? args[0] : {}
  const output = isRecord(args[1]) ? args[1] : {}
  const candidates: unknown[] = [
    isRecord(output["message"]) ? output["message"]["parts"] : undefined,
    output["parts"],
    isRecord(input["message"]) ? input["message"]["parts"] : undefined,
    input["parts"],
  ]
  for (const candidate of candidates) {
    if (Array.isArray(candidate)) return candidate as Array<Record<string, unknown>>
  }
  return undefined
}

function firstValue(records: Record<string, unknown>[], keys: string[]): string | undefined {
  for (const record of records) {
    const value = valueByKeys(record, keys)
    if (value) return value
  }
  return undefined
}
function argsRecord(record: Record<string, unknown>): Record<string, unknown> {
  return isRecord(record["args"]) ? record["args"] : {}
}

export function createKeywordModesFeature(deps: KeywordModesDeps = {}): MicroFeature {
  return defineFeature({
    name: "keyword-modes",
    apiVersion: 1,
    provides: ["keywords"],
    claims: { tools: [] },
    init(ctx) {
      let cachedUltrawork: string | undefined
      const armedMarkers = new Set<string>()
      // Loader failure (missing staged/repo assets): log and do not arm the
      // mode. Nothing is injected and the failure is not cached, so a later
      // trigger can succeed once assets are staged.
      let cachedMassUlw: string | undefined
      const resolveMassUlw = (): string | undefined => {
        if (cachedMassUlw) return cachedMassUlw
        try {
          const loaded = loadMassUlwDirective()
          if (loaded.trim().length > 0) {
            cachedMassUlw = loaded
            return cachedMassUlw
          }
          ctx.log("keyword-modes: mass-ulw directive loader returned empty; mode not armed", { error: "empty mass-ulw directive" })
          return undefined
        } catch (err) {
          ctx.log("keyword-modes: mass-ulw directive loader failed; mode not armed", { error: err instanceof Error ? err.message : String(err) })
          return undefined
        }
      }
      const resolveUltrawork = (): string | undefined => {
        if (cachedUltrawork) return cachedUltrawork
        try {
          const loaded: unknown = (deps.loadUltraworkPrompt ?? defaultLoadUltraworkPrompt)()
          if (typeof loaded === "string" && loaded.trim().length > 0) {
            cachedUltrawork = loaded
            return cachedUltrawork
          }
          ctx.log("keyword-modes: ultrawork prompt loader returned empty prompt; ultrawork mode not armed", { error: "empty ultrawork prompt" })
          return undefined
        } catch (err) {
          ctx.log("keyword-modes: ultrawork prompt loader failed; ultrawork mode not armed", { error: err instanceof Error ? err.message : String(err) })
          return undefined
        }
      }
      return {
        hooks: [
          {
            slot: "prompt.admission",
            mode: "open",
            handler: async (...args: unknown[]) => {
              const { sessionID, texts } = extractUserTexts(args)
              if (!sessionID || texts.length === 0) return
              const detected = [...new Set(texts.flatMap((text) => detectKeywords(text)))]
              for (const mode of detected) {
                // "mass-ulw" contains "ulw": when mass matches, its directive
                // governs (it drives workflow/ulw_loop itself); skip the plain
                // ultrawork append for the same message to avoid duplication.
                if (mode === "ultrawork" && detected.includes("mass-ulw")) continue
                const text = mode === "ultrawork" ? resolveUltrawork() : mode === "mass-ulw" ? resolveMassUlw() : MODE_PROMPTS[mode]
                if (!text) continue
                // Admission-time delivery must MUTATE the admitted prompt: a
                // gate dispatch (session.prompt) issued during admission is
                // silently dropped by the host (proven in sandbox + live
                // sessions: dispatch logs success, no message is stored).
                // V1: appended part rides chat.message output. V2: the bridge
                // folds appended parts into prompt.text. Gate remains the
                // fallback only when no mutable parts array exists.
                const markerKey = `keyword:${sessionID}:${mode}`
                let already = armedMarkers.has(markerKey)
                if (!already && ctx.storage) {
                  try { already = (await ctx.storage.get(markerKey)) === true } catch { already = false }
                }
                if (already) {
                  ctx.log(`keyword-modes: ${mode} already armed for session, skipping`, { sessionID, mode })
                  continue
                }
                armedMarkers.add(markerKey)
                try { await ctx.storage?.set(markerKey, true) } catch { /* closure marker above still dedupes */ }
                const parts = mutablePromptParts(args)
                if (parts) {
                  if (process.env.OMO_PORT_DEBUG === "1") process.stderr.write(`[omo-hook] keyword ${mode} appended to prompt parts session=${sessionID} len=${text.length}\n`)
                  parts.push({ type: "text", text, synthetic: true })
                  ctx.log(`keyword-modes: ${mode} appended to admitted prompt`, { sessionID, mode })
                  continue
                }
                try {
                  const result = await ctx.injector.inject({ sessionID, role: "system", text, marker: `keyword-${mode}`, source: "keyword-modes" })
                  ctx.log(`keyword-modes: ${mode} injection ${result.status}`, { sessionID, mode, status: result.status })
                } catch (err) {
                  const error = err instanceof Error ? err.message : String(err)
                  ctx.log(`keyword-modes: ${mode} injection failed`, { sessionID, mode, error })
                }
              }
            },
          },
        ],
      }
    },
  })
}

export function createPlannerFeature(): MicroFeature {
  return defineFeature({
    name: "planner",
    apiVersion: 1,
    claims: { agents: ["planner"], tools: [] },
    init(ctx) {
      return {
        agents: {
          planner: { description: "Planning agent. Writes markdown plans only; non-markdown write/edit calls are blocked by the md-only guard.", mode: "all" },
        },
        hooks: [
          {
            slot: "tool.before",
            mode: "guard",
            handler: async (...args: unknown[]) => {
              const input = isRecord(args[0]) ? args[0] : {}
              const output = isRecord(args[1]) ? args[1] : {}
              const inputArgs = argsRecord(input)
              const outputArgs = argsRecord(output)
              const tool = firstValue([input, output], TOOL_KEYS) ?? ""
              if (tool.toLowerCase() !== "write" && tool.toLowerCase() !== "edit") return
              if (firstValue([input, inputArgs, output, outputArgs], AGENT_KEYS) !== "planner") return
              const path = firstValue([outputArgs, inputArgs, input, output], PATH_KEYS)
              if (path && /\.md$/i.test(path.trim())) return
              ctx.log("planner: md-only guard blocked non-markdown write/edit", { tool, path: path ?? "(unknown)" })
              throw new Error(`planner is md-only: refusing ${tool} on non-markdown path ${path ?? "(unknown)"}`)
            },
          },
        ],
      }
    },
  })
}
