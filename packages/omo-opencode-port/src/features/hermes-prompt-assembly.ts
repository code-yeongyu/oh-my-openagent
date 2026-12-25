// Hermes-parity reimplementation (Nous Research Hermes Agent, MIT).
// Source behavior: `hermes-agent` agent/system_prompt.py
// (build_system_prompt_parts three tiers, _identity_parts,
// _memory_parts, _skills_prompt, _timestamp_line,
// _resolve_platform_hint, _model_gate, _frozen_plugin_prompt_sections),
// agent/prompt_builder.py (load_soul_md, build_context_files_prompt
// precedence + caps, build_environment_hints,
// build_skills_system_prompt), agent/subdirectory_hints.py
// (SubdirectoryHintTracker), agent/prompt_refresh.py (epoch-stamped
// rebuild), agent/prompt_caching.py (cache decoration).
// W4 rows H018-H029 (S1-P01..P12). File reads run through an injected
// reader; the default reader is the only filesystem touch and reads
// only (writes stay under the ctx dataDir via owning services).

import { existsSync, readFileSync } from "node:fs"
import { join } from "node:path"
import { defineFeature, type FeatureContext, type MicroFeature } from "../kernel/micro-feature.ts"
import { scanForThreats } from "./hermes-memory-layers.ts"
import { composeMemoryContextBlock } from "./hermes-memory-providers.ts"

export type HermesFileReader = (path: string) => string | null

export function defaultHermesFileReader(path: string): string | null {
  try {
    if (!existsSync(path)) return null
    return readFileSync(path, "utf8")
  } catch {
    return null
  }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value)
}

function cleanParts(parts: readonly (string | undefined | null)[]): string[] {
  return parts.filter((p): p is string => typeof p === "string" && p.trim() !== "").map((p) => p.trimEnd())
}

// ---------------------------------------------------------------------------
// P02: identity slot
// ---------------------------------------------------------------------------

export const HERMES_DEFAULT_AGENT_IDENTITY = [
  "You are an autonomous agent operating in a terminal environment.",
  "Act on the user's request directly, verify your work, and report what changed.",
].join("\n")

export interface HermesIdentityResult {
  identity: string
  source: "soul" | "default"
  warnings: string[]
}

/**
 * Identity slot (P02): SOUL.md from the profile home is identity #1,
 * else the default identity. A SOUL.md with threat findings warns but
 * is kept unless the operator marks it distribution-owned (then it is
 * replaced by the default identity, fail-closed).
 */
export function resolveHermesIdentitySlot(input: {
  profileHome: string
  readFile?: HermesFileReader
  distributionOwnedSoul?: boolean
}): HermesIdentityResult {
  const read = input.readFile ?? defaultHermesFileReader
  const soul = read(join(input.profileHome, "SOUL.md"))
  if (soul === null || soul.trim() === "") {
    return { identity: HERMES_DEFAULT_AGENT_IDENTITY, source: "default", warnings: [] }
  }
  const findings = scanForThreats(soul)
  if (findings.length > 0 && input.distributionOwnedSoul === true) {
    return {
      identity: HERMES_DEFAULT_AGENT_IDENTITY,
      source: "default",
      warnings: [`SOUL.md blocked (distribution-owned): threat findings ${findings.join(", ")}`],
    }
  }
  return {
    identity: soul.trim(),
    source: "soul",
    warnings: findings.length > 0 ? [`SOUL.md contains threat-pattern matches (${findings.join(", ")}); kept with warning`] : [],
  }
}

// ---------------------------------------------------------------------------
// P03: project context files, one type wins
// ---------------------------------------------------------------------------

export const HERMES_CONTEXT_FILE_DEFAULT_CAP_CHARS = 20_000
export const HERMES_CONTEXT_FILE_DYNAMIC_CAP_CHARS = 500_000
const CONTEXT_WINDOW_FRACTION = 0.06

export function hermesContextFileCapChars(windowTokens?: number): number {
  if (windowTokens === undefined || !(windowTokens > 0)) return HERMES_CONTEXT_FILE_DEFAULT_CAP_CHARS
  return Math.min(HERMES_CONTEXT_FILE_DYNAMIC_CAP_CHARS, Math.max(HERMES_CONTEXT_FILE_DEFAULT_CAP_CHARS, Math.floor(windowTokens * 4 * CONTEXT_WINDOW_FRACTION)))
}

function ancestorsUpTo(cwd: string, stopAt?: string): string[] {
  const out: string[] = []
  let current = cwd
  for (;;) {
    out.push(current)
    if (stopAt !== undefined && current === stopAt) break
    if (current === "/" || current.endsWith("/")) break
    const slash = current.lastIndexOf("/")
    if (slash <= 0) break
    current = current.slice(0, slash)
  }
  return out
}

function truncateToCap(text: string, cap: number): string {
  if (text.length <= cap) return text
  return `${text.slice(0, cap)}\n[context files truncated at ${cap} chars]`
}

export interface HermesContextFilesResult {
  text: string
  sourceType: "hermes" | "agents" | "claude" | "cursor" | "none"
  files: string[]
  warnings: string[]
}

/**
 * Project context files (P03), one type wins: .hermes.md/HERMES.md
 * walking cwd up to the git root, then the AGENTS.md chain from the
 * git root down to cwd (AGENTS.override.md beats AGENTS.md per
 * directory), then CLAUDE.md in cwd, then .cursorrules plus
 * .cursor/rules/*.mdc in cwd. Repo files with threat findings are
 * blocked (the user's own SOUL.md is P02's warn-only lane). The
 * install-tree fallback is suppressed: no path outside the walk is
 * ever consulted.
 */
export function buildHermesContextFilesPrompt(input: {
  cwd: string
  gitRoot?: string
  readFile?: HermesFileReader
  windowTokens?: number
  listDir?: (path: string) => string[]
  soulAlreadyIdentity?: boolean
}): HermesContextFilesResult {
  const read = input.readFile ?? defaultHermesFileReader
  const cap = hermesContextFileCapChars(input.windowTokens)
  const warnings: string[] = []
  const accept = (path: string, content: string): string | undefined => {
    const findings = scanForThreats(content)
    if (findings.length > 0) {
      warnings.push(`context file blocked: ${path} (${findings.join(", ")})`)
      return undefined
    }
    return `[${path}]\n${content.trim()}`
  }
  const segments: string[] = []
  const files: string[] = []
  const walkDirs = ancestorsUpTo(input.cwd, input.gitRoot)

  // Tier 1: .hermes.md / HERMES.md walking up to the git root.
  for (const dir of walkDirs) {
    for (const name of [".hermes.md", "HERMES.md"]) {
      const path = join(dir, name)
      const content = read(path)
      if (content !== null && content.trim() !== "") {
        const accepted = accept(path, content)
        if (accepted !== undefined) {
          segments.push(accepted)
          files.push(path)
        }
      }
    }
    if (segments.length > 0) break
  }
  if (segments.length > 0) {
    return { text: truncateToCap(segments.join("\n\n"), cap), sourceType: "hermes", files, warnings }
  }

  // Tier 2: AGENTS.md chain, git root down to cwd (override wins per dir).
  const chain = [...walkDirs].reverse()
  for (const dir of chain) {
    const overridePath = join(dir, "AGENTS.override.md")
    const plainPath = join(dir, "AGENTS.md")
    const override = read(overridePath)
    const chosenPath = override !== null && override.trim() !== "" ? overridePath : plainPath
    const content = chosenPath === overridePath ? override : read(plainPath)
    if (content !== null && content.trim() !== "") {
      const accepted = accept(chosenPath, content)
      if (accepted !== undefined) {
        segments.push(accepted)
        files.push(chosenPath)
      }
    }
  }
  if (segments.length > 0) {
    return { text: truncateToCap(segments.join("\n\n"), cap), sourceType: "agents", files, warnings }
  }

  // Tier 3: CLAUDE.md in cwd only.
  const claudePath = join(input.cwd, "CLAUDE.md")
  const claude = read(claudePath)
  if (claude !== null && claude.trim() !== "") {
    const accepted = accept(claudePath, claude)
    if (accepted !== undefined) {
      return { text: truncateToCap(accepted, cap), sourceType: "claude", files: [claudePath], warnings }
    }
  }

  // Tier 4: .cursorrules + .cursor/rules/*.mdc in cwd.
  const cursorPaths: string[] = []
  const cursorrules = join(input.cwd, ".cursorrules")
  if (read(cursorrules)?.trim()) cursorPaths.push(cursorrules)
  if (input.listDir !== undefined) {
    const rulesDir = join(input.cwd, ".cursor", "rules")
    for (const name of input.listDir(rulesDir).sort()) {
      if (name.endsWith(".mdc")) cursorPaths.push(join(rulesDir, name))
    }
  }
  for (const path of cursorPaths) {
    const content = read(path)
    if (content === null || content.trim() === "") continue
    const accepted = accept(path, content)
    if (accepted !== undefined) {
      segments.push(accepted)
      files.push(path)
    }
  }
  if (segments.length > 0) {
    return { text: truncateToCap(segments.join("\n\n"), cap), sourceType: "cursor", files, warnings }
  }
  return { text: "", sourceType: "none", files, warnings }
}

// ---------------------------------------------------------------------------
// P04: subdirectory AGENTS.md hints appended to tool results
// ---------------------------------------------------------------------------

export const HERMES_SUBDIR_HINT_CAP_CHARS = 32_000

function pathCandidatesFromValue(value: unknown, out: string[]): void {
  if (typeof value === "string") {
    if (value.startsWith("/") || value.startsWith("./") || value.startsWith("../")) out.push(value)
  } else if (Array.isArray(value)) {
    for (const item of value) pathCandidatesFromValue(item, out)
  } else if (isRecord(value)) {
    for (const item of Object.values(value)) pathCandidatesFromValue(item, out)
  }
}

function headTailTruncate(text: string, cap: number): string {
  if (text.length <= cap) return text
  const half = Math.floor(cap / 2)
  return `${text.slice(0, half)}\n[... subdirectory hints truncated ...]\n${text.slice(text.length - half)}`
}

/**
 * Subdirectory hint tracker (P04): as tool calls touch files under
 * cwd subdirectories, that subdirectory's AGENTS.md is appended to
 * the tool result exactly once per session. Paths outside cwd are
 * rejected. Hints never enter the system prompt.
 */
export class HermesSubdirectoryHintTracker {
  private readonly seen = new Set<string>()
  private readonly read: HermesFileReader
  constructor(
    private readonly opts: { cwd: string; readFile?: HermesFileReader; capChars?: number },
  ) {
    this.read = opts.readFile ?? defaultHermesFileReader
  }

  get seenDirs(): readonly string[] {
    return [...this.seen]
  }

  hintsForPaths(filePaths: readonly string[]): string {
    const blocks: string[] = []
    for (const rawPath of filePaths) {
      const absolute = rawPath.startsWith("/") ? rawPath : join(this.opts.cwd, rawPath)
      if (absolute !== this.opts.cwd && !absolute.startsWith(`${this.opts.cwd}/`)) continue
      const parent = absolute.slice(0, absolute.lastIndexOf("/")) || "/"
      const relDirs: string[] = []
      let current = parent
      while (current !== this.opts.cwd && current.startsWith(`${this.opts.cwd}/`)) {
        relDirs.push(current)
        current = current.slice(0, current.lastIndexOf("/"))
      }
      for (const dir of [...relDirs].reverse()) {
        if (this.seen.has(dir)) continue
        this.seen.add(dir)
        const content = this.read(join(dir, "AGENTS.md"))
        if (content !== null && content.trim() !== "") {
          blocks.push(`[${join(dir, "AGENTS.md")}]\n${content.trim()}`)
        }
      }
    }
    if (blocks.length === 0) return ""
    return headTailTruncate(blocks.join("\n\n"), this.opts.capChars ?? HERMES_SUBDIR_HINT_CAP_CHARS)
  }

  appendHintsToToolResult(resultText: string, args: unknown): string {
    const candidates: string[] = []
    pathCandidatesFromValue(args, candidates)
    const hints = this.hintsForPaths(candidates)
    if (hints === "") return resultText
    return `${resultText}\n\n${hints}`
  }
}

// ---------------------------------------------------------------------------
// P05: skills index + pinned skills
// ---------------------------------------------------------------------------

export interface HermesSkillIndexEntry {
  name: string
  description?: string
  category?: string
}

export function renderHermesSkillsIndex(skills: readonly HermesSkillIndexEntry[]): string {
  if (skills.length === 0) return ""
  const sorted = [...skills].sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0))
  const lines = sorted.map((s) => {
    const label = s.category !== undefined && s.category !== "" ? `${s.category}/${s.name}` : s.name
    return s.description !== undefined && s.description !== "" ? `- ${label}: ${s.description}` : `- ${label}`
  })
  return ["Available skills:", ...lines].join("\n")
}

export function renderHermesPinnedSkillsBlock(pinned: readonly string[]): string {
  if (pinned.length === 0) return ""
  return ["Pinned skills (auto-loaded):", ...[...pinned].sort().map((n) => `- ${n}`)].join("\n")
}

// ---------------------------------------------------------------------------
// P07: environment / platform hints
// ---------------------------------------------------------------------------

export const RUNTIME_ENVIRONMENT_HEADING = "## Runtime Environment"
export const RUNTIME_ENVIRONMENT_HEADING_END = "## End Runtime Environment"

export function resolveHermesPlatformHint(
  platform: string,
  config: unknown,
): { hint: string; mode: "replace" | "append" | "default"; malformed: boolean } {
  const block = isRecord(config) && isRecord(config["platform_hints"]) ? config["platform_hints"] : undefined
  const raw = block?.[platform]
  if (raw === undefined) return { hint: "", mode: "default", malformed: false }
  if (typeof raw === "string") return { hint: raw, mode: "replace", malformed: false }
  if (isRecord(raw) && typeof raw["append"] === "string") return { hint: raw["append"], mode: "append", malformed: false }
  if (isRecord(raw) && typeof raw["replace"] === "string") return { hint: raw["replace"], mode: "replace", malformed: false }
  return { hint: "", mode: "default", malformed: true }
}

export function buildHermesEnvironmentHints(input: {
  platform: string
  cwd: string
  homeDir?: string
  model?: string
  config?: unknown
}): { block: string; warnings: string[] } {
  const warnings: string[] = []
  const resolved = resolveHermesPlatformHint(input.platform, input.config)
  if (resolved.malformed) warnings.push(`platform_hints.${input.platform} is malformed; using the default environment hints`)
  const base = [
    `Platform: ${input.platform}`,
    `Working directory: ${input.cwd}`,
    ...(input.homeDir !== undefined ? [`Home: ${input.homeDir}`] : []),
    ...(input.model !== undefined ? [`Model: ${input.model}`] : []),
  ].join("\n")
  const body = resolved.mode === "replace" && resolved.hint !== "" ? resolved.hint : resolved.mode === "append" ? `${base}\n${resolved.hint}` : base
  return { block: `${RUNTIME_ENVIRONMENT_HEADING}\n${body}\n${RUNTIME_ENVIRONMENT_HEADING_END}`, warnings }
}

// ---------------------------------------------------------------------------
// P08: model-gated guidance blocks
// ---------------------------------------------------------------------------

export const HERMES_MODEL_GATE_LISTS: Readonly<Record<string, readonly string[]>> = {
  tool_use_enforcement: ["gpt-", "claude", "gemini", "llama", "qwen", "grok"],
  execution_guidance: ["gpt-", "claude", "gemini", "llama", "qwen"],
}

export function hermesModelGateAllows(gate: unknown, model: string, autoList: readonly string[] = []): boolean {
  if (gate === true) return true
  if (gate === false) return false
  if (typeof gate === "string") {
    if (gate === "auto") return autoList.some((s) => model.toLowerCase().includes(s.toLowerCase()))
    return model.toLowerCase().includes(gate.toLowerCase())
  }
  if (Array.isArray(gate)) return gate.some((s) => typeof s === "string" && model.toLowerCase().includes(s.toLowerCase()))
  return false
}

const TASK_COMPLETION_GUIDANCE = "Complete the task end to end: when a tool result answers the request, deliver the final answer instead of narrating next steps."
const PARALLEL_TOOL_GUIDANCE = "When independent tool calls are available together, issue them in one round; when calls depend on each other, sequence them."
const STEER_CHANNEL_GUIDANCE = "Mid-turn corrections can arrive as standalone user rows after a tool result; treat the latest such row as the current instruction."
const TOOL_USE_ENFORCEMENT_GUIDANCE = "Use tools for actions in the environment instead of describing actions you will take later."
const GOOGLE_OPERATIONAL_GUIDANCE = "For Google-family models: ground operational claims in tool output before stating them."
const EXECUTION_GUIDANCE = "Execute the plan step by step, verifying each mutating step before moving on."

export function buildHermesModelGatedGuidance(input: {
  model: string
  hasTools: boolean
  oneshotOrCron?: boolean
  config?: { toolUseEnforcement?: unknown; executionGuidance?: unknown }
}): string[] {
  const model = input.model
  const lower = model.toLowerCase()
  const blocks: string[] = []
  if (input.hasTools) {
    blocks.push(TASK_COMPLETION_GUIDANCE, PARALLEL_TOOL_GUIDANCE)
  }
  if (input.oneshotOrCron !== true) blocks.push(STEER_CHANNEL_GUIDANCE)
  if (hermesModelGateAllows(input.config?.toolUseEnforcement ?? "auto", model, HERMES_MODEL_GATE_LISTS["tool_use_enforcement"]!)) {
    blocks.push(TOOL_USE_ENFORCEMENT_GUIDANCE)
    if (lower.includes("gemini") || lower.includes("google")) blocks.push(GOOGLE_OPERATIONAL_GUIDANCE)
  }
  if (hermesModelGateAllows(input.config?.executionGuidance ?? "auto", model, HERMES_MODEL_GATE_LISTS["execution_guidance"]!)) {
    blocks.push(EXECUTION_GUIDANCE)
  }
  return blocks
}

// ---------------------------------------------------------------------------
// P10: frozen plugin prompt sections
// ---------------------------------------------------------------------------

export type HermesPluginSectionRenderer = () => string

export function freezeHermesPluginSections(
  renderers: Readonly<Record<string, HermesPluginSectionRenderer>>,
  previous: Readonly<Record<string, string>> = {},
): { sections: Record<string, string>; blocks: string[] } {
  const sections: Record<string, string> = {}
  for (const name of Object.keys(renderers).sort()) {
    let rendered: string
    try {
      rendered = renderers[name]!()
    } catch {
      rendered = previous[name] ?? ""
    }
    sections[name] = rendered
  }
  const blocks = Object.keys(sections).sort().map((name) => `[plugin-section:${name} chars=${sections[name]!.length}]\n${sections[name]!}`)
  return { sections, blocks }
}

// ---------------------------------------------------------------------------
// P11: byte-stable datelines + profile line
// ---------------------------------------------------------------------------

export function formatHermesOffset(offsetMinutes: number): string {
  const sign = offsetMinutes >= 0 ? "+" : "-"
  const abs = Math.abs(offsetMinutes)
  const hh = String(Math.floor(abs / 60)).padStart(2, "0")
  const mm = String(abs % 60).padStart(2, "0")
  return `${sign}${hh}:${mm}`
}

/**
 * Date-only timestamp line (P11). Same day + same inputs produce
 * identical bytes; a rebuild on a later day appends the rebuild-day
 * suffix instead of silently changing the anchored session-start date.
 */
export function buildHermesTimestampLine(input: {
  nowMs: number
  sessionStartedMs: number
  tzOffsetMinutes?: number
  rebuiltAtMs?: number
}): string {
  const tz = input.tzOffsetMinutes ?? 0
  const dayOf = (ms: number): string => new Date(ms + tz * 60_000).toISOString().slice(0, 10)
  const today = dayOf(input.nowMs)
  const started = dayOf(input.sessionStartedMs)
  const lines = [`Date: ${today} (${formatHermesOffset(tz)})`, `Session started: ${started}`]
  if (input.rebuiltAtMs !== undefined && dayOf(input.rebuiltAtMs) !== started) {
    lines[1] = `${lines[1]!} (built ${started}, rebuilt ${dayOf(input.rebuiltAtMs)})`
  }
  return lines.join("\n")
}

export function buildHermesProfileLine(profile: string): string {
  return `Active profile: ${profile}`
}

// ---------------------------------------------------------------------------
// P01/P06/P09/P12: three-tier assembly + cache + refresh epochs
// ---------------------------------------------------------------------------

export interface HermesPromptAssemblyInputs {
  identity: string
  codingBrief?: string
  pinnedSkills?: readonly string[]
  guidanceBlocks?: readonly string[]
  systemMessage?: string
  contextFilesText?: string
  workspaceSnapshot?: string
  skillsIndex?: string
  memoryBlocks?: readonly string[]
  externalMemoryBlock?: string
  pluginBlocks?: readonly string[]
  profileLine?: string
  timestampLine?: string
  environmentBlock?: string
}

export interface HermesSystemPromptParts {
  stable: string
  context: string
  volatile: string
  text: string
}

export function buildHermesSystemPromptParts(inputs: HermesPromptAssemblyInputs): HermesSystemPromptParts {
  const stable = cleanParts([inputs.identity, inputs.codingBrief, renderHermesPinnedSkillsBlock(inputs.pinnedSkills ?? []), ...(inputs.guidanceBlocks ?? [])]).join("\n\n")
  const context = cleanParts([inputs.systemMessage, inputs.contextFilesText, inputs.workspaceSnapshot]).join("\n\n")
  const memoryFenced = composeMemoryContextBlock(cleanParts([...(inputs.memoryBlocks ?? []), inputs.externalMemoryBlock]))
  const volatile = cleanParts([inputs.skillsIndex, memoryFenced !== "" ? memoryFenced : undefined, ...(inputs.pluginBlocks ?? []), inputs.profileLine, inputs.timestampLine, inputs.environmentBlock]).join("\n\n")
  const text = cleanParts([stable, context, volatile]).join("\n\n")
  return { stable, context, volatile, text }
}

/** Ephemeral system prompt (P09): injected at API-call time only, never cached into a tier. */
export function hermesEphemeralSystemBlock(ephemeral: string | undefined): string {
  return ephemeral !== undefined && ephemeral.trim() !== "" ? ephemeral.trim() : ""
}

export type HermesPromptRebuildReason = "compression" | "refresh" | "initial"

export interface HermesCachedSystemPrompt {
  parts: HermesSystemPromptParts
  buildCount: number
  epoch: number
  reason: HermesPromptRebuildReason
}

/**
 * Built-once-per-session cache (P01/P12): get() returns the identical
 * bytes until a sanctioned rebuild (compression or an epoch-stamped
 * refresh with a strictly newer epoch). Mid-conversation calls never
 * rebuild.
 */
export class HermesSystemPromptCache {
  private cached: HermesCachedSystemPrompt | undefined
  private builds = 0
  private epoch = 0

  get(build: () => HermesSystemPromptParts): HermesCachedSystemPrompt {
    if (this.cached !== undefined) return this.cached
    this.builds += 1
    this.cached = { parts: build(), buildCount: this.builds, epoch: this.epoch, reason: "initial" }
    return this.cached
  }

  rebuild(build: () => HermesSystemPromptParts, reason: Exclude<HermesPromptRebuildReason, "initial">): HermesCachedSystemPrompt {
    this.builds += 1
    this.cached = { parts: build(), buildCount: this.builds, epoch: this.epoch, reason }
    return this.cached
  }

  stampPromptEpoch(epoch: number): void {
    if (epoch > this.epoch) this.epoch = epoch
  }

  requestedEpoch(): number {
    return this.epoch
  }

  storedEpoch(): number {
    return this.cached?.epoch ?? this.epoch
  }

  rebuildForRefresh(build: () => HermesSystemPromptParts, requestedEpoch: number): HermesCachedSystemPrompt {
    this.stampPromptEpoch(requestedEpoch)
    if (this.cached !== undefined && this.cached.epoch >= requestedEpoch) return this.cached
    return this.rebuild(build, "refresh")
  }

  invalidate(reason: Exclude<HermesPromptRebuildReason, "initial">): void {
    void reason
    this.cached = undefined
  }

  buildCount(): number {
    return this.builds
  }
}

// ---------------------------------------------------------------------------
// Prompt-cache decoration markers (consumed per-iteration by the loop)
// ---------------------------------------------------------------------------

export const HERMES_PROMPT_CACHE_MARKERS = {
  stable: "[cache:stable]",
  context: "[cache:context]",
  volatile: "[cache:volatile]",
} as const

export function decorateHermesPartsForPromptCache(
  parts: HermesSystemPromptParts,
  provider: string,
): HermesSystemPromptParts & { decoratedProvider: string } {
  const lower = provider.toLowerCase()
  if (lower.includes("anthropic")) {
    return {
      stable: `${parts.stable}\n${HERMES_PROMPT_CACHE_MARKERS.stable}`,
      context: `${parts.context}\n${HERMES_PROMPT_CACHE_MARKERS.context}`,
      volatile: `${parts.volatile}\n${HERMES_PROMPT_CACHE_MARKERS.volatile}`,
      text: `${parts.text}\n${HERMES_PROMPT_CACHE_MARKERS.stable} ${HERMES_PROMPT_CACHE_MARKERS.context} ${HERMES_PROMPT_CACHE_MARKERS.volatile}`,
      decoratedProvider: provider,
    }
  }
  return { ...parts, decoratedProvider: provider }
}

export function parseHermesPromptAssemblyConfig(input: unknown): Record<string, unknown> {
  if (input !== null && typeof input === "object" && !Array.isArray(input)) return input as Record<string, unknown>
  return {}
}

export interface HermesPromptAssemblyFeatureDeps {
  readFile?: HermesFileReader
  listDir?: (path: string) => string[]
  pluginRenderers?: Readonly<Record<string, HermesPluginSectionRenderer>>
}

/**
 * hermes-prompt-assembly microlith (services-only, zero tools).
 * Provides `hermes-prompt-assembly` with a per-feature prompt cache;
 * sessions are keyed by the caller through getForSession.
 */
export function createHermesPromptAssemblyFeature(deps: HermesPromptAssemblyFeatureDeps = {}): MicroFeature<Record<string, unknown>> {
  const caches = new Map<string, HermesSystemPromptCache>()
  const cacheFor = (sessionKey: string): HermesSystemPromptCache => {
    let cache = caches.get(sessionKey)
    if (cache === undefined) {
      cache = new HermesSystemPromptCache()
      caches.set(sessionKey, cache)
    }
    return cache
  }
  return defineFeature<Record<string, unknown>>({
    name: "hermes-prompt-assembly",
    apiVersion: 1,
    provides: ["hermes-prompt-assembly"],
    configSchema: { parse: parseHermesPromptAssemblyConfig },
    init(ctx: FeatureContext<Record<string, unknown>>) {
      const service = {
        cacheFor,
        buildParts: buildHermesSystemPromptParts,
        resolveIdentity: (input: { profileHome: string }) => resolveHermesIdentitySlot({ ...input, readFile: deps.readFile }),
        contextFiles: (input: { cwd: string; gitRoot?: string; windowTokens?: number }) =>
          buildHermesContextFilesPrompt({ ...input, readFile: deps.readFile, listDir: deps.listDir }),
        environmentHints: buildHermesEnvironmentHints,
        timestampLine: buildHermesTimestampLine,
      }
      ctx.services.set("hermes-prompt-assembly", service)
      ctx.log("hermes-prompt-assembly ready", {})
      return {}
    },
  })
}
