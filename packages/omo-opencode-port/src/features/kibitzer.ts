// Kibitzer microlith (port): child-session recall sidecar. Nudges reach a
// session only through the request.context.messages context transform
// (take-once drain). They never travel through PromptGate injector delivery:
// the gated prompt route is inject() above, and this feature uses the
// context route by design. Compaction drops held nudges.
//
// Tool parity with the Senpi sidecar (read/grep/session_entries/memory/nudge
// in packages/omo-senpi/src/components/memory/kibitzer/tools/): the five
// sidecar tools are exposed here as kibitzer_read / kibitzer_grep /
// kibitzer_session_entries / kibitzer_memory_search / kibitzer_nudge, all
// behind the same triple gate as the admin tools. read/grep never leave the
// memory agent directory (traversal and symlink escapes refused); grep
// delegates to the memory engine search when one resolves and otherwise
// scans the memory notes on disk; memory_search delegates to the injected
// or services-held MemoryEnginePort; nudge enqueues under caps (queue cap
// per session, text cap, path-safe sessionID) and still delivers through
// the context transform, take-once.

import { existsSync, readdirSync, readFileSync, realpathSync, statSync } from "node:fs"
import { isAbsolute, join, relative, resolve, sep } from "node:path"
import type { ToolContext, V1ToolDefinition } from "../kernel/host-types.ts"
import { defineFeature, type FeatureContext, type MicroFeature } from "../kernel/micro-feature.ts"
import { canonicalAgentDir } from "../kernel/paths.ts"
import { createKibitzerFeeder, toolArgsTextOf, type KibitzerFeeder } from "./kibitzer-feeder.ts"
import type { MemoryEnginePort, MemoryRecallDocument, MemoryRecord } from "./memory.ts"

export type { KibitzerFeeder, KibitzerFeederStatus } from "./kibitzer-feeder.ts"

export interface KibitzerNudge {
  sessionID: string
  text: string
}

export interface KibitzerConfig {
  enabled: boolean
}

export type KibitzerObservationKind = "queued" | "drained" | "dropped"

export interface KibitzerObservation {
  sessionID: string
  text: string
  kind: KibitzerObservationKind
  at: string
  source: "queue" | "observation-log"
}

export const KIBITZER_QUEUE_CAP_PER_SESSION = 16
export const KIBITZER_NUDGE_TEXT_CAP_CHARS = 2000
export const KIBITZER_READ_CAP_CHARS = 6000
export const KIBITZER_GREP_CAP_MATCHES = 40
export const KIBITZER_GREP_LINE_CAP_CHARS = 200
export const KIBITZER_GREP_SCAN_FILES = 500
export const KIBITZER_GREP_SCAN_FILE_BYTES = 256 * 1024
export const KIBITZER_SESSION_ENTRIES_CAP = 30
export const KIBITZER_MEMORY_SEARCH_CAP = 50

export const KIBITZER_TOOL_NAMES = [
  "kibitzer_status",
  "kibitzer_enqueue",
  "kibitzer_drain",
  "kibitzer_read",
  "kibitzer_grep",
  "kibitzer_session_entries",
  "kibitzer_memory_search",
  "kibitzer_nudge",
] as const

/** Memory engine surface the feeder and the read tools need; list/recallCorpus optional. */
export interface KibitzerMemoryEngineLike extends Pick<MemoryEnginePort, "search"> {
  list?: MemoryEnginePort["list"]
  recallCorpus?: NonNullable<MemoryEnginePort["recallCorpus"]>
}

export interface KibitzerFeatureDeps {
  queue?: KibitzerQueue
  /** Engine used by kibitzer_grep / kibitzer_memory_search and the feeder corpus when present. */
  memoryEngine?: KibitzerMemoryEngineLike
  /** Judge for the feeder; wins over the services "generate-text" function. */
  generateText?: (prompt: string) => Promise<unknown>
  /** Feeder corpus override; undefined return means recall unavailable (feeder dormant). */
  recallCorpus?: (agentID: string) => Promise<readonly MemoryRecallDocument[] | undefined>
  /** Feeder clock for the accepted-wake cooldown (tests inject a fake). */
  now?: () => number
  /** Feeder candidates cap (senpi memory.recall.max_items, default 2). */
  feederMaxItems?: number
  /** Memory agent directory confining kibitzer_read / kibitzer_grep. Defaults to ctx.paths.agentDir. */
  agentDir?: string
  /**
   * Observation log consulted by kibitzer_session_entries (array of records
   * carrying sessionID/sessionId, or a thunk returning one). When absent the
   * services map keys "kibitzer:observationLog" / "kibitzer:observations"
   * are consulted; the queue's own observation history is always included.
   */
  observationLog?: readonly unknown[] | (() => readonly unknown[])
}

const OBSERVATION_LOG_CAP = 512
const SKIPPED_GREP_DIRS = new Set([".git", "node_modules"])

export class KibitzerQueue {
  private readonly bySession = new Map<string, KibitzerNudge[]>()
  private readonly observations: KibitzerObservation[] = []

  private record(kind: KibitzerObservationKind, nudge: KibitzerNudge): void {
    this.observations.push({ sessionID: nudge.sessionID, text: nudge.text, kind, at: new Date().toISOString(), source: "queue" })
    if (this.observations.length > OBSERVATION_LOG_CAP) {
      this.observations.splice(0, this.observations.length - OBSERVATION_LOG_CAP)
    }
  }

  enqueue(nudge: KibitzerNudge): void {
    const held = this.bySession.get(nudge.sessionID) ?? []
    held.push({ sessionID: nudge.sessionID, text: nudge.text })
    this.bySession.set(nudge.sessionID, held)
    this.record("queued", nudge)
  }

  drainTakeOnce(sessionID?: string): KibitzerNudge[] {
    if (sessionID !== undefined) {
      const held = this.bySession.get(sessionID) ?? []
      this.bySession.delete(sessionID)
      for (const nudge of held) this.record("drained", nudge)
      return held.map((n) => ({ ...n }))
    }
    const all: KibitzerNudge[] = []
    for (const held of this.bySession.values()) all.push(...held.map((n) => ({ ...n })))
    for (const nudge of all) this.record("drained", nudge)
    this.bySession.clear()
    return all
  }

  dropHeld(sessionID?: string): void {
    if (sessionID !== undefined) {
      for (const nudge of this.bySession.get(sessionID) ?? []) this.record("dropped", nudge)
      this.bySession.delete(sessionID)
    } else {
      for (const held of this.bySession.values()) for (const nudge of held) this.record("dropped", nudge)
      this.bySession.clear()
    }
  }

  count(sessionID?: string): number {
    if (sessionID !== undefined) return this.bySession.get(sessionID)?.length ?? 0
    let total = 0
    for (const held of this.bySession.values()) total += held.length
    return total
  }

  sessionCount(): number {
    return this.bySession.size
  }

  /** Held nudges for a session, peeked without draining. */
  peek(sessionID: string): KibitzerNudge[] {
    return (this.bySession.get(sessionID) ?? []).map((n) => ({ ...n }))
  }

  /** Recorded enqueue/drain/drop history for a session (or all sessions). */
  observed(sessionID?: string): KibitzerObservation[] {
    return this.observations
      .filter((o) => sessionID === undefined || o.sessionID === sessionID)
      .map((o) => ({ ...o }))
  }
}

function stringArg(args: Record<string, unknown>, key: string): string {
  const value = args[key]
  return typeof value === "string" ? value : ""
}

function numberArg(args: Record<string, unknown>, key: string): number | undefined {
  const value = args[key]
  return typeof value === "number" && Number.isFinite(value) ? value : undefined
}

function disabled(): { error: string } {
  return { error: "kibitzer disabled" }
}

function isEnabled(ctx: FeatureContext<KibitzerConfig>): boolean {
  if (ctx.config?.enabled !== true) return false
  const options = ctx.options ?? {}
  const features: unknown = options["features"]
  const nested =
    features && typeof features === "object" ? (features as Record<string, unknown>)["kibitzer"] === true : false
  if (options["kibitzer"] !== true && !nested) return false
  return process.env.OMO_PORT_KIBITZER === "1"
}

function parseKibitzerConfig(input: unknown): KibitzerConfig {
  if (input === true) return { enabled: true }
  if (!input || typeof input !== "object") return { enabled: false }
  return { enabled: (input as Record<string, unknown>)["enabled"] === true }
}

function isRecordLike(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value)
}

function inputRecordField(input: unknown, key: string): unknown {
  return isRecordLike(input) ? input[key] : undefined
}

function extractSessionID(input: unknown): string | undefined {
  if (!input || typeof input !== "object") return undefined
  const rec = input as Record<string, unknown>
  const sid = rec["sessionID"] ?? rec["sessionId"]
  return typeof sid === "string" && sid.length > 0 ? sid : undefined
}

function appendTextPart(output: unknown, text: string): boolean {
  if (!output || typeof output !== "object") return false
  const messages: unknown = (output as Record<string, unknown>)["messages"]
  if (!Array.isArray(messages)) return false
  const part = { type: "text", text }
  const first: unknown = messages[0]
  if (first && typeof first === "object") {
    const holder = first as Record<string, unknown>
    const parts: unknown = holder["parts"]
    if (Array.isArray(parts)) {
      parts.push(part)
    } else {
      holder["parts"] = [part]
    }
    return true
  }
  messages.push({ parts: [part] })
  return true
}

function agentOf(toolCtx: ToolContext | undefined): string {
  const agent = toolCtx?.agent
  return typeof agent === "string" && agent.trim() ? agent.trim() : "default"
}

function isPathSafeSessionID(sessionID: string): boolean {
  return (
    sessionID.length <= 128 &&
    !sessionID.includes("/") &&
    !sessionID.includes("\\") &&
    !sessionID.includes("\0") &&
    sessionID !== "." &&
    sessionID !== ".." &&
    !sessionID.includes("..")
  )
}

function validateNudge(sessionID: string, text: string, queue: KibitzerQueue): { error: string } | undefined {
  if (!sessionID) return { error: "sessionID is required" }
  if (!isPathSafeSessionID(sessionID)) return { error: "sessionID must be a path-safe identifier" }
  if (!text.trim()) return { error: "text is required" }
  if (text.length > KIBITZER_NUDGE_TEXT_CAP_CHARS) {
    return { error: `text exceeds ${KIBITZER_NUDGE_TEXT_CAP_CHARS} character cap` }
  }
  if (queue.count(sessionID) >= KIBITZER_QUEUE_CAP_PER_SESSION) {
    return { error: `kibitzer queue full for session (cap ${KIBITZER_QUEUE_CAP_PER_SESSION})` }
  }
  return undefined
}

type InsideResult = { ok: true; path: string; rel: string } | { ok: false; error: string }

function isInside(parent: string, child: string): boolean {
  const rel = relative(parent, child)
  return rel === "" || (rel !== ".." && !rel.startsWith(`..${sep}`) && !isAbsolute(rel))
}

function realRootOf(root: string): string {
  try {
    return realpathSync(root)
  } catch {
    return root
  }
}

/** Confine a caller-supplied path to root: traversal, absolute paths, and symlink escapes are refused. */
function resolveInside(root: string, input: string): InsideResult {
  const trimmed = input.trim()
  if (!trimmed) return { ok: false, error: "path is required" }
  if (trimmed.includes("\0")) return { ok: false, error: "path must not contain NUL" }
  if (isAbsolute(trimmed)) return { ok: false, error: "path escapes the memory agent directory" }
  const lexical = resolve(root, trimmed)
  if (!isInside(root, lexical)) return { ok: false, error: "path escapes the memory agent directory" }
  if (existsSync(lexical)) {
    const realRoot = realRootOf(root)
    let realTarget: string
    try {
      realTarget = realpathSync(lexical)
    } catch {
      return { ok: false, error: "path escapes the memory agent directory" }
    }
    if (!isInside(realRoot, realTarget)) return { ok: false, error: "path escapes the memory agent directory" }
    return { ok: true, path: realTarget, rel: relative(realRoot, realTarget) }
  }
  return { ok: true, path: lexical, rel: relative(root, lexical) }
}

function toPosix(path: string): string {
  return path.split(sep).join("/")
}

function collectGrepFiles(root: string): string[] {
  const out: string[] = []
  const walk = (dir: string): void => {
    if (out.length >= KIBITZER_GREP_SCAN_FILES) return
    let entries
    try {
      entries = readdirSync(dir, { withFileTypes: true })
    } catch {
      return
    }
    entries.sort((a, b) => a.name.localeCompare(b.name))
    for (const entry of entries) {
      if (entry.isSymbolicLink()) continue
      if (entry.isDirectory()) {
        if (!SKIPPED_GREP_DIRS.has(entry.name)) walk(join(dir, entry.name))
      } else if (entry.isFile()) {
        out.push(join(dir, entry.name))
        if (out.length >= KIBITZER_GREP_SCAN_FILES) return
      }
    }
  }
  const rootStat = (() => {
    try {
      return statSync(root)
    } catch {
      return undefined
    }
  })()
  if (rootStat?.isFile()) return [root]
  walk(root)
  return out
}

function grepFilesystem(
  agentDir: string,
  scanRoot: string,
  pattern: string,
): { matches: Array<{ path: string; line?: number; text: string }>; truncated: boolean; source: "filesystem" } {
  const files = collectGrepFiles(scanRoot)
  const needle = pattern.toLowerCase()
  const matches: Array<{ path: string; line?: number; text: string }> = []
  let truncated = files.length >= KIBITZER_GREP_SCAN_FILES
  for (const file of files) {
    if (matches.length >= KIBITZER_GREP_CAP_MATCHES) {
      truncated = true
      break
    }
    let size: number
    try {
      size = statSync(file).size
    } catch {
      continue
    }
    if (size > KIBITZER_GREP_SCAN_FILE_BYTES) continue
    let content: string
    try {
      content = readFileSync(file, "utf8")
    } catch {
      continue
    }
    const rel = toPosix(relative(agentDir, file))
    const lines = content.split("\n")
    for (let i = 0; i < lines.length; i++) {
      const line = lines[i] ?? ""
      if (line.toLowerCase().includes(needle)) {
        matches.push({ path: rel, line: i + 1, text: line.slice(0, KIBITZER_GREP_LINE_CAP_CHARS) })
        if (matches.length >= KIBITZER_GREP_CAP_MATCHES) {
          truncated = true
          break
        }
      }
    }
  }
  return { matches, truncated, source: "filesystem" }
}

function serviceObservations(
  ctx: FeatureContext<KibitzerConfig>,
  deps: KibitzerFeatureDeps | undefined,
  sessionID: string,
): KibitzerObservation[] {
  const direct =
    deps?.observationLog ?? ctx.services.get("kibitzer:observationLog") ?? ctx.services.get("kibitzer:observations")
  let raw: unknown = direct
  if (typeof direct === "function") {
    try {
      raw = (direct as () => unknown)()
    } catch {
      raw = undefined
    }
  }
  if (!Array.isArray(raw)) return []
  const out: KibitzerObservation[] = []
  for (const rec of raw) {
    if (!rec || typeof rec !== "object") continue
    const record = rec as Record<string, unknown>
    const sid = record["sessionID"] ?? record["sessionId"]
    if (sid !== sessionID) continue
    const text = typeof record["text"] === "string" ? record["text"] : ""
    const kindValue = record["kind"]
    const kind: KibitzerObservationKind =
      kindValue === "queued" || kindValue === "drained" || kindValue === "dropped" ? kindValue : "queued"
    const at = typeof record["at"] === "string" ? record["at"] : ""
    out.push({ sessionID, text, kind, at, source: "observation-log" })
  }
  return out
}

export function createKibitzerFeature(deps?: KibitzerFeatureDeps): MicroFeature<KibitzerConfig> {
  return defineFeature<KibitzerConfig>({
    name: "kibitzer",
    apiVersion: 1,
    requires: ["memory"],
    configSchema: { parse: parseKibitzerConfig },
    claims: { tools: [...KIBITZER_TOOL_NAMES] },
    async init(ctx) {
      const queue = deps?.queue ?? new KibitzerQueue()
      ctx.services.set("kibitzer:queue", queue)
      const enabled = (): boolean => isEnabled(ctx)
      const agentDir = (): string => deps?.agentDir ?? ctx.paths?.agentDir ?? canonicalAgentDir()
      const resolveEngineFull = (): KibitzerMemoryEngineLike | undefined => {
        if (deps?.memoryEngine && typeof deps.memoryEngine.search === "function") return deps.memoryEngine
        const svc: unknown = ctx.services.get("memory")
        if (svc && typeof svc === "object") {
          const candidate = svc as KibitzerMemoryEngineLike
          if (
            typeof candidate.search === "function" ||
            typeof candidate.list === "function" ||
            typeof candidate.recallCorpus === "function"
          ) {
            return candidate
          }
        }
        return undefined
      }
      const resolveEngine = (): Pick<MemoryEnginePort, "search"> | undefined => {
        const engine = resolveEngineFull()
        return engine && typeof engine.search === "function" ? engine : undefined
      }
      const corpusDocumentOf = (record: MemoryRecord): MemoryRecallDocument => {
        const firstLine = record.text.split(/\r?\n/).map((l) => l.trim()).find((l) => l.length > 0) ?? ""
        return {
          path: record.id,
          description: firstLine.replace(/\s+/g, " ").slice(0, 200) || "memory note",
          body: record.text,
        }
      }
      const resolveCorpus = async (agentID: string): Promise<readonly MemoryRecallDocument[] | undefined> => {
        if (deps?.recallCorpus) return deps.recallCorpus(agentID)
        const engine = resolveEngineFull()
        if (!engine) return undefined
        if (typeof engine.recallCorpus === "function") return engine.recallCorpus(agentID)
        if (typeof engine.list === "function") {
          const records = await engine.list(agentID)
          return records.filter((r) => r.id.length > 0 && r.text.trim().length > 0).map(corpusDocumentOf)
        }
        return undefined
      }
      // Feeder: capture hooks below snapshot + offer detached; accepted
      // judge nudges land in this same queue and drain unchanged.
      const feeder = createKibitzerFeeder({
        enqueue: (nudge) => queue.enqueue(nudge),
        queueCount: (sessionID) => queue.count(sessionID),
        queueCapPerSession: KIBITZER_QUEUE_CAP_PER_SESSION,
        isEnabled: enabled,
        ...(deps?.generateText ? { generateText: deps.generateText } : {}),
        resolveGenerateText: () => ctx.services.get("generate-text"),
        resolveCorpus,
        fetchMessages: async (sessionID) => {
          const messages = ctx.client?.session?.messages
          if (typeof messages !== "function") throw new Error("host client has no session.messages")
          return messages({ path: { id: sessionID } })
        },
        ...(deps?.now ? { now: deps.now } : {}),
        ...(deps?.feederMaxItems !== undefined ? { maxItems: deps.feederMaxItems } : {}),
        log: (msg, meta) => ctx.log(msg, meta),
      })
      ctx.services.set("kibitzer:feeder", feeder)
      const tools: Record<string, V1ToolDefinition> = {
        kibitzer_status: {
          description: "Report kibitzer gate state and held nudge counts.",
          args: { type: "object", properties: {} },
          async execute() {
            if (!enabled()) return disabled()
            return { enabled: true, queued: queue.count(), sessions: queue.sessionCount(), feeder: feeder.status() }
          },
        },
        kibitzer_enqueue: {
          description: "Hold a nudge for a child session (test/admin).",
          args: {
            type: "object",
            properties: { sessionID: { type: "string" }, text: { type: "string" } },
            required: ["sessionID", "text"],
          },
          async execute(args) {
            if (!enabled()) return disabled()
            const sessionID = stringArg(args, "sessionID")
            const text = stringArg(args, "text")
            const invalid = validateNudge(sessionID, text, queue)
            if (invalid) return invalid
            queue.enqueue({ sessionID, text })
            return { enqueued: true, sessionID, pending: queue.count(sessionID) }
          },
        },
        kibitzer_drain: {
          description: "Drain held nudges for a session (take-once).",
          args: { type: "object", properties: { sessionID: { type: "string" } }, required: ["sessionID"] },
          async execute(args) {
            if (!enabled()) return disabled()
            const sessionID = stringArg(args, "sessionID")
            if (!sessionID) return { error: "sessionID is required" }
            return queue.drainTakeOnce(sessionID)
          },
        },
        kibitzer_read: {
          description:
            "Read a file inside the memory agent directory (senpi sidecar `read`). Traversal, absolute paths, and symlink escapes are refused; output is capped.",
          args: {
            type: "object",
            properties: { path: { type: "string" } },
            required: ["path"],
          },
          async execute(args) {
            if (!enabled()) return disabled()
            const root = agentDir()
            const resolved = resolveInside(root, stringArg(args, "path"))
            if (!resolved.ok) return { error: resolved.error }
            let stat
            try {
              stat = statSync(resolved.path)
            } catch {
              return { error: `file not found: ${toPosix(resolved.rel)}` }
            }
            if (!stat.isFile()) return { error: `not a file: ${toPosix(resolved.rel)}` }
            let content: string
            try {
              content = readFileSync(resolved.path, "utf8")
            } catch {
              return { error: `file not found: ${toPosix(resolved.rel)}` }
            }
            return {
              path: toPosix(resolved.rel),
              text: content.slice(0, KIBITZER_READ_CAP_CHARS),
              truncated: content.length > KIBITZER_READ_CAP_CHARS,
            }
          },
        },
        kibitzer_grep: {
          description:
            "Search memory notes for a pattern (senpi sidecar `grep`): delegates to the memory engine search when one resolves, otherwise scans the memory notes on disk. An optional path confines the scan inside the memory agent directory.",
          args: {
            type: "object",
            properties: { pattern: { type: "string" }, path: { type: "string" } },
            required: ["pattern"],
          },
          async execute(args, toolCtx) {
            if (!enabled()) return disabled()
            const pattern = stringArg(args, "pattern")
            if (!pattern.trim()) return { error: "pattern is required" }
            const root = agentDir()
            const pathArg = stringArg(args, "path")
            let scanRoot = join(root, "memory")
            if (pathArg) {
              const resolved = resolveInside(root, pathArg)
              if (!resolved.ok) return { error: resolved.error }
              scanRoot = resolved.path
            }
            const engine = resolveEngine()
            if (engine) {
              try {
                const hits = await engine.search(agentOf(toolCtx), pattern, KIBITZER_GREP_CAP_MATCHES)
                if (Array.isArray(hits) && hits.length > 0) {
                  return {
                    matches: hits.slice(0, KIBITZER_GREP_CAP_MATCHES).map((hit) => ({
                      path: typeof hit.id === "string" ? hit.id : "",
                      text: typeof hit.text === "string" ? hit.text.slice(0, KIBITZER_GREP_LINE_CAP_CHARS) : "",
                      ...(typeof hit.score === "number" ? { score: hit.score } : {}),
                    })),
                    truncated: hits.length > KIBITZER_GREP_CAP_MATCHES,
                    source: "memory-engine" as const,
                  }
                }
              } catch {
                // fall through to the on-disk notes scan
              }
            }
            if (!existsSync(scanRoot)) {
              return { matches: [], truncated: false, source: "filesystem" as const, reason: "memory directory not found" }
            }
            return grepFilesystem(root, scanRoot, pattern)
          },
        },
        kibitzer_session_entries: {
          description:
            "Queued and observed entries for a session (senpi sidecar `session_entries`): the queue's own observation history plus any services observation log, without draining.",
          args: {
            type: "object",
            properties: { sessionID: { type: "string" } },
            required: ["sessionID"],
          },
          async execute(args) {
            if (!enabled()) return disabled()
            const sessionID = stringArg(args, "sessionID")
            if (!sessionID) return { error: "sessionID is required" }
            const fromLog = serviceObservations(ctx, deps, sessionID)
            const fromQueue = queue.observed(sessionID)
            const entries = [...fromLog, ...fromQueue].slice(-KIBITZER_SESSION_ENTRIES_CAP)
            const queued = queue.count(sessionID)
            if (entries.length === 0) {
              return { entries: [], queued, reason: "no queued or observed entries for session" }
            }
            return {
              entries,
              queued,
              source: fromLog.length > 0 ? ("queue+observation-log" as const) : ("queue" as const),
            }
          },
        },
        kibitzer_memory_search: {
          description:
            "Search memory through the memory engine (senpi sidecar `memory` search): delegates to the injected or services-held MemoryEnginePort.",
          args: {
            type: "object",
            properties: { query: { type: "string" }, limit: { type: "number" } },
            required: ["query"],
          },
          async execute(args, toolCtx) {
            if (!enabled()) return disabled()
            const query = stringArg(args, "query")
            if (!query.trim()) return { error: "query is required" }
            const engine = resolveEngine()
            if (!engine) return { error: "memory engine unavailable" }
            const requested = numberArg(args, "limit")
            const limit =
              requested === undefined
                ? undefined
                : Math.min(KIBITZER_MEMORY_SEARCH_CAP, Math.max(0, Math.floor(requested)))
            return engine.search(agentOf(toolCtx), query, limit)
          },
        },
        kibitzer_nudge: {
          description:
            "The sidecar's only act (senpi sidecar `nudge`): hold a nudge for a session through the context transform. Caps: 16 queued per session, 2000 chars of text, path-safe sessionID.",
          args: {
            type: "object",
            properties: { sessionID: { type: "string" }, text: { type: "string" } },
            required: ["sessionID", "text"],
          },
          async execute(args) {
            if (!enabled()) return disabled()
            const sessionID = stringArg(args, "sessionID")
            const text = stringArg(args, "text")
            const invalid = validateNudge(sessionID, text, queue)
            if (invalid) return invalid
            queue.enqueue({ sessionID, text })
            return { enqueued: true, sessionID, pending: queue.count(sessionID) }
          },
        },
      }
      const hookTextOf = (input: unknown, output: unknown): string | undefined => {
        const collect = (parts: unknown): string[] => {
          if (!Array.isArray(parts)) return []
          const texts: string[] = []
          for (const part of parts) {
            if (typeof part === "string") texts.push(part)
            else if (part && typeof part === "object") {
              const text = (part as Record<string, unknown>)["text"]
              if (typeof text === "string") texts.push(text)
            }
          }
          return texts
        }
        const fromOutput = isRecordLike(output) ? collect(isRecordLike(output["message"]) ? output["message"]["parts"] : output["parts"]) : []
        const fromInput = isRecordLike(input) ? collect(input["parts"]) : []
        const texts = fromOutput.length > 0 ? fromOutput : fromInput
        const joined = texts.join("\n").trim()
        return joined.length > 0 ? joined : undefined
      }
      const hookAgentOf = (input: unknown): string | undefined => {
        if (!isRecordLike(input)) return undefined
        const agent = input["agent"]
        return typeof agent === "string" && agent.trim().length > 0 ? agent.trim() : undefined
      }
      const kickCapture = (run: () => Promise<unknown>): void => {
        try {
          void run().catch((error: unknown) => {
            ctx.log("kibitzer feeder capture failed", { error: error instanceof Error ? error.message : String(error) })
          })
        } catch (error: unknown) {
          ctx.log("kibitzer feeder capture failed", { error: error instanceof Error ? error.message : String(error) })
        }
      }
      return {
        tools,
        hooks: [
          {
            // Capture + offer only, detached: never blocks the host turn.
            slot: "prompt.admission",
            mode: "open",
            handler(input: unknown, output: unknown) {
              if (!enabled()) return
              const sessionID = extractSessionID(input)
              if (!sessionID) return
              const hookText = hookTextOf(input, output)
              kickCapture(() =>
                feeder.captureAndOffer({
                  sessionID,
                  ...(hookAgentOf(input) !== undefined ? { agentID: hookAgentOf(input) } : {}),
                  ...(hookText !== undefined ? { hookText } : {}),
                }),
              )
            },
          },
          {
            // Tool call capture offers (mirrors senpi tool_call); detached.
            slot: "tool.before",
            mode: "open",
            handler(input: unknown, output: unknown) {
              if (!enabled()) return
              const sessionID = extractSessionID(input)
              if (!sessionID) return
              const tool =
                (isRecordLike(input) && typeof input["tool"] === "string" ? input["tool"] : undefined) ??
                (isRecordLike(input) && typeof input["toolID"] === "string" ? input["toolID"] : undefined) ??
                "tool"
              const args = isRecordLike(output)
                ? (output["args"] ?? inputRecordField(input, "args") ?? inputRecordField(input, "input"))
                : inputRecordField(input, "args") ?? inputRecordField(input, "input")
              const hookToolText = toolArgsTextOf(tool, args)
              kickCapture(() =>
                feeder.captureAndOffer({
                  sessionID,
                  ...(hookAgentOf(input) !== undefined ? { agentID: hookAgentOf(input) } : {}),
                  hookTool: tool,
                  ...(hookToolText.trim().length > 0 ? { hookToolText } : {}),
                }),
              )
            },
          },
          {
            // Tool result capture only, never an offer (mirrors senpi).
            slot: "tool.after",
            mode: "open",
            handler(input: unknown, output: unknown) {
              if (!enabled()) return
              const sessionID = extractSessionID(input)
              if (!sessionID) return
              const tool =
                (isRecordLike(input) && typeof input["tool"] === "string" ? input["tool"] : undefined) ??
                (isRecordLike(input) && typeof input["toolID"] === "string" ? input["toolID"] : undefined) ??
                "tool"
              const rawResult = isRecordLike(output)
                ? (output["output"] ?? output["result"] ?? inputRecordField(input, "output") ?? inputRecordField(input, "result"))
                : inputRecordField(input, "output") ?? inputRecordField(input, "result")
              const resultText =
                typeof rawResult === "string" ? rawResult : rawResult === undefined ? undefined : toolArgsTextOf(tool, rawResult)
              kickCapture(() =>
                feeder.captureOnly({
                  sessionID,
                  tool,
                  ...(resultText !== undefined && resultText.trim().length > 0 ? { resultText } : {}),
                  isError: isRecordLike(output) ? output["error"] !== undefined : false,
                }),
              )
            },
          },
          {
            slot: "request.context.messages",
            mode: "open",
            async handler(input: unknown, output: unknown) {
              const sessionID = extractSessionID(input)
              if (!sessionID) return
              const nudges = queue.drainTakeOnce(sessionID)
              // Append in order and track the first undelivered nudge: a
              // false return or a throw mid-loop re-enqueues only the
              // nudges from that index on, so drained-but-undelivered
              // text is never lost and delivered text is not duplicated.
              let index = 0
              try {
                for (; index < nudges.length; index++) {
                  if (!appendTextPart(output, nudges[index]!.text)) break
                }
              } catch { /* re-enqueue the undelivered tail below */ }
              for (let i = index; i < nudges.length; i++) queue.enqueue(nudges[i]!)
            },
          },
          {
            slot: "session.compacting",
            mode: "open",
            async handler(input: unknown) {
              const sessionID = extractSessionID(input)
              queue.dropHeld(sessionID)
              if (sessionID !== undefined) feeder.resetSession(sessionID)
            },
          },
        ],
      }
    },
  })
}
