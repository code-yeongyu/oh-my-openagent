// Memory microlith (port). Vocabulary (remember/search/list/recall, agentID,
// tags, score) aligns with @oh-my-opencode/memory-core. MemoryEnginePort is
// implemented by MemoryCoreEngine (real memory-core, lazy) with
// JsonlMemoryEngine as the recorded fallback. Pins are context-kind only
// (request.context.messages), never via injector. Depth operations
// (reflect/dream/palace) live behind MemoryDepthPort in memory-depth.ts.
// Facts/people/agreements lanes (memory_facts/memory_people/memory_agreements)
// read the REAL committed core repo files when present (notes/facts/*.md,
// people/<slug>/card.md + system/human.md parsed with core parsePeopleCard,
// system/agreements.md via core agreementItemsOf over GitMemoryRepo HEAD);
// when that lane is absent/empty they fall back to a labelled local grouping
// over the active engine records. Every lane result carries source.
// Commands are claims-only in V1 (no command handler dispatch here); the
// claimed commands map to tools/depth ops in this feature (see claims below).
// /sleeptime (resolved memory settings view) and /recompile (prompt-cache
// bust + recompile from HEAD) have no mechanism in this port and are NOT
// claimed. Mutating tools (remember/reflect/dream) refuse __synthetic calls.

import { randomUUID } from "node:crypto"
import { appendFileSync, existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs"
import { dirname, join } from "node:path"
import type { ToolContext, V1ToolDefinition } from "../kernel/host-types.ts"
import { defineFeature, type MicroFeature } from "../kernel/micro-feature.ts"
import { canonicalAgentDir } from "../kernel/paths.ts"
import { isMemoryCoreAvailable, MemoryCoreEngine, MemoryCoreUnavailableError } from "./memory-core-engine.ts"
import {
  composeMemoryDepth,
  JsonlDepthAdapter,
  MemoryCoreDepthAdapter,
  type MemoryDepthPort,
} from "./memory-depth.ts"

export { isMemoryCoreAvailable, MemoryCoreEngine, MemoryCoreUnavailableError }
export type {
  GenerateTextFn,
  GenerateTextFunction,
  MemoryCoreDepthAdapterOptions,
  MemoryDepthPort,
  MemoryDreamResult,
  MemoryPalaceResult,
  MemoryReflectResult,
} from "./memory-depth.ts"
export { JsonlDepthAdapter, MemoryCoreDepthAdapter } from "./memory-depth.ts"

export interface MemoryRecord { id: string; text: string; tags: string[]; createdAt: string }
export interface MemorySearchHit { id: string; text: string; score: number; tags: string[] }
/** One corpus document for recall planning. `path` is the record id, as in search hits. */
export interface MemoryRecallDocument { path: string; description: string; body: string }
export interface MemoryEnginePort {
  remember(agentID: string, text: string, tags?: string[]): Promise<{ id: string }>
  search(agentID: string, query: string, limit?: number): Promise<MemorySearchHit[]>
  list(agentID: string): Promise<MemoryRecord[]>
  recall(agentID: string, id: string): Promise<MemoryRecord | null>
  /**
   * Corpus documents for the kibitzer feeder planner. Optional so existing
   * engines stay valid; consumers fall back to list() when it is absent.
   * The feature wrapper below always provides it (via list() if needed).
   */
  recallCorpus?(agentID: string): Promise<MemoryRecallDocument[]>
}

function recallDocumentOf(record: MemoryRecord): MemoryRecallDocument {
  const firstLine = record.text.split(/\r?\n/).map((l) => l.trim()).find((l) => l.length > 0) ?? ""
  const description = firstLine.replace(/\s+/g, " ").slice(0, 200) || "memory note"
  return { path: record.id, description, body: record.text }
}

export type MemoryLaneSource = "core" | "local-fallback"

export interface MemoryFactItem {
  id: string
  text: string
  tags: string[]
  createdAt: string
  path?: string
}
export interface MemoryFactsResult {
  items: MemoryFactItem[]
  total: number
  source: MemoryLaneSource
  reason?: string
}
export interface MemoryPersonSummary {
  slug: string
  entries: Array<{ prefix: string; content: string }>
  observations: string[]
  records: MemoryRecord[]
}
export interface MemoryPeopleResult {
  people: MemoryPersonSummary[]
  total: number
  source: MemoryLaneSource
  reason?: string
}
export interface MemoryAgreementItem {
  id: string
  scope: string
  by: string
  text: string
  n: number
  since?: string
  last?: string
  status: string
}
export interface MemoryAgreementsResult {
  items: MemoryAgreementItem[]
  total: number
  source: MemoryLaneSource
  reason?: string
}

const DEFAULT_LIMIT = 10
const MAX_LIMIT = 50

function sanitizeAgentID(agentID: string): string {
  const safe = agentID.replace(/[^A-Za-z0-9._-]/g, "_")
  return safe === "" || safe === "." || safe === ".." ? "default" : safe
}
function tokenize(text: string): string[] { return text.toLowerCase().match(/[\p{L}\p{N}]+/gu) ?? [] }
function parseRecord(line: string): MemoryRecord | null {
  let raw: unknown
  try { raw = JSON.parse(line) } catch { return null }
  if (!raw || typeof raw !== "object") return null
  const rec = raw as Record<string, unknown>
  const id = rec["id"]
  const text = rec["text"]
  if (typeof id !== "string" || typeof text !== "string") return null
  const tagsRaw: unknown = rec["tags"]
  const tags = Array.isArray(tagsRaw) ? tagsRaw.filter((t: unknown): t is string => typeof t === "string") : []
  const createdAt = rec["createdAt"]
  return { id, text, tags, createdAt: typeof createdAt === "string" ? createdAt : "" }
}

export class JsonlMemoryEngine implements MemoryEnginePort {
  constructor(private readonly explicitAgentDir?: string) {}
  private fileFor(agentID: string): string {
    const envSet = Boolean(process.env.OMO_CODING_AGENT_DIR || process.env.SENPI_CODING_AGENT_DIR || process.env.PI_CODING_AGENT_DIR)
    const base = envSet || !this.explicitAgentDir ? canonicalAgentDir() : this.explicitAgentDir
    return join(base, "memory", "agents", sanitizeAgentID(agentID), "memories.jsonl")
  }
  private readAll(agentID: string): MemoryRecord[] {
    let raw: string
    try { raw = readFileSync(this.fileFor(agentID), "utf8") } catch { return [] }
    const out: MemoryRecord[] = []
    for (const line of raw.split("\n")) {
      const rec = line.trim() ? parseRecord(line) : null
      if (rec) out.push(rec)
    }
    return out
  }
  async remember(agentID: string, text: string, tags: string[] = []): Promise<{ id: string }> {
    if (!text.trim()) throw new Error("text is required")
    const record: MemoryRecord = { id: randomUUID(), text, tags: [...tags], createdAt: new Date().toISOString() }
    const file = this.fileFor(agentID)
    mkdirSync(dirname(file), { recursive: true })
    appendFileSync(file, `${JSON.stringify(record)}\n`, "utf8")
    return { id: record.id }
  }
  async search(agentID: string, query: string, limit: number = DEFAULT_LIMIT): Promise<MemorySearchHit[]> {
    const cap = Math.min(MAX_LIMIT, Math.max(0, Math.floor(Number.isFinite(limit) ? limit : DEFAULT_LIMIT)))
    if (cap === 0) return []
    const queryTokens = [...new Set(tokenize(query))]
    if (queryTokens.length === 0) return []
    const scored: Array<{ hit: MemorySearchHit; index: number }> = []
    this.readAll(agentID).forEach((rec, index) => {
      const docTokens = new Set(tokenize(`${rec.text} ${rec.tags.join(" ")}`))
      const matched = queryTokens.filter((t) => docTokens.has(t)).length
      if (matched === 0) return
      scored.push({ hit: { id: rec.id, text: rec.text, score: matched / queryTokens.length, tags: [...rec.tags] }, index })
    })
    scored.sort((a, b) => b.hit.score - a.hit.score || b.index - a.index)
    return scored.slice(0, cap).map((s) => s.hit)
  }
  async list(agentID: string): Promise<MemoryRecord[]> { return this.readAll(agentID) }
  async recall(agentID: string, id: string): Promise<MemoryRecord | null> { return this.readAll(agentID).find((r) => r.id === id) ?? null }
  async recallCorpus(agentID: string): Promise<MemoryRecallDocument[]> {
    return this.readAll(agentID).filter((r) => r.id.length > 0 && r.text.trim().length > 0).map(recallDocumentOf)
  }
  async remove(agentID: string, id: string): Promise<boolean> {
    const all = this.readAll(agentID)
    const next = all.filter((r) => r.id !== id)
    if (next.length === all.length) return false
    const file = this.fileFor(agentID)
    mkdirSync(dirname(file), { recursive: true })
    writeFileSync(file, next.length > 0 ? `${next.map((r) => JSON.stringify(r)).join("\n")}\n` : "", "utf8")
    return true
  }
}

// --- facts/people/agreements core lanes (real committed repo files) ---
// Probed headless against @oh-my-opencode/memory-core: GitMemoryRepo +
// buildIdentityPaths read committed HEAD; parsePeopleCard and
// agreementItemsOf/readAgreementsAt are exported pure parsers. There is no
// core "list facts" export: the facts lane in a core repo is notes/facts/*.md
// (dated fact files written by applyFactsBatch), read here at HEAD. A lane
// that is absent (no repo/file) returns null so the caller falls back to the
// labelled local grouping over active engine records.

interface LaneRepoLike {
  dir: string
  head(): Promise<string | null>
  lsTree(revision?: string, path?: string): Promise<string[]>
  show(revision: string, path: string): Promise<string>
}
interface LaneCoreModule {
  GitMemoryRepo?: new (options: { dir: string; agentId: string }) => LaneRepoLike
  buildIdentityPaths?: (memoryRoot: string, id: string) => { repo: string; locks: string }
  parseMemoryFile?: (content: string) => { body: string }
  parsePeopleCard?: (
    text: string,
    limits: { maxEntries: number; maxEntryChars: number },
  ) => { card: { entries: readonly { prefix: string; content: string }[]; observations?: readonly { entries: readonly { content: string }[] }[] } }
  agreementItemsOf?: (content: string | undefined) => readonly {
    id: string; scope: string; by: string; text: string; n: number; since?: string; last?: string; status: string
  }[]
  readAgreementsAt?: (repo: LaneRepoLike, revision: string) => Promise<string | undefined>
}

let laneModulePromise: Promise<LaneCoreModule | undefined> | undefined
function loadLaneModule(): Promise<LaneCoreModule | undefined> {
  laneModulePromise ??= import("@oh-my-opencode/memory-core")
    .then((mod) => mod as unknown as LaneCoreModule)
    .catch(() => {
      laneModulePromise = undefined
      return undefined
    })
  return laneModulePromise
}

function laneBaseDir(explicitAgentDir?: string): string {
  const envSet = Boolean(process.env.OMO_CODING_AGENT_DIR || process.env.SENPI_CODING_AGENT_DIR || process.env.PI_CODING_AGENT_DIR)
  return envSet || !explicitAgentDir ? canonicalAgentDir() : explicitAgentDir
}

async function coreLaneRepo(
  agentID: string,
  explicitAgentDir?: string,
): Promise<{ mod: LaneCoreModule; repo: LaneRepoLike } | null> {
  const mod = await loadLaneModule()
  if (!mod || typeof mod.GitMemoryRepo !== "function" || typeof mod.buildIdentityPaths !== "function") return null
  const safe = sanitizeAgentID(agentID)
  let paths: { repo: string }
  try {
    paths = mod.buildIdentityPaths(join(laneBaseDir(explicitAgentDir), "memory"), safe)
  } catch {
    return null
  }
  if (!existsSync(join(paths.repo, ".git"))) return null
  const repo = new mod.GitMemoryRepo({ dir: paths.repo, agentId: safe })
  return (await repo.head().catch(() => null)) ? { mod, repo } : null
}

function laneBody(mod: LaneCoreModule, content: string): string {
  if (typeof mod.parseMemoryFile === "function") {
    try {
      return mod.parseMemoryFile(content).body
    } catch {
      // fall through to the manual strip below
    }
  }
  if (!content.startsWith("---\n") && !content.startsWith("---\r\n")) return content
  const close = content.indexOf("\n---", 3)
  return close < 0 ? content : content.slice(close + 4).replace(/^\r?\n/, "")
}

async function coreFactsLane(agentID: string, explicitAgentDir?: string): Promise<MemoryFactsResult | null> {
  const prepared = await coreLaneRepo(agentID, explicitAgentDir)
  if (!prepared) return null
  const paths = (await prepared.repo.lsTree("HEAD").catch(() => [] as string[]))
    .filter((p) => p.startsWith("notes/facts/") && p.endsWith(".md"))
    .sort()
  if (paths.length === 0) return null
  const items: MemoryFactItem[] = []
  for (const path of paths) {
    const body = laneBody(prepared.mod, await prepared.repo.show("HEAD", path))
    body.split("\n").forEach((line, index) => {
      const trimmed = line.trim()
      if (!trimmed) return
      const dated = /^- \[(\d{4}-\d{2}-\d{2})\]\s+(.+)$/.exec(trimmed)
      items.push({
        id: `${path}#${index + 1}`,
        text: dated?.[2] ?? trimmed.replace(/^- /, ""),
        tags: ["fact"],
        createdAt: dated?.[1] ?? "",
        path,
      })
    })
  }
  return items.length > 0 ? { items, total: items.length, source: "core" } : null
}

const PEOPLE_LIMITS = { maxEntries: 200, maxEntryChars: 4000 }

async function corePeopleLane(agentID: string, explicitAgentDir?: string): Promise<MemoryPeopleResult | null> {
  const prepared = await coreLaneRepo(agentID, explicitAgentDir)
  if (!prepared) return null
  const tree = await prepared.repo.lsTree("HEAD").catch(() => [] as string[])
  const cardPaths = tree.filter(
    (p) => p === "system/human.md" || (p.startsWith("people/") && p.endsWith("/card.md")),
  )
  if (cardPaths.length === 0) return null
  const people: MemoryPersonSummary[] = []
  for (const path of [...cardPaths].sort()) {
    const slug = path === "system/human.md" ? "human" : path.split("/")[1] ?? "unknown"
    const body = laneBody(prepared.mod, await prepared.repo.show("HEAD", path))
    let entries: Array<{ prefix: string; content: string }> = []
    let observations: string[] = []
    if (typeof prepared.mod.parsePeopleCard === "function") {
      const parsed = prepared.mod.parsePeopleCard(body, PEOPLE_LIMITS)
      entries = parsed.card.entries.map((e) => ({ prefix: e.prefix, content: e.content }))
      observations = (parsed.card.observations ?? []).flatMap((g) => g.entries.map((e) => e.content))
    } else {
      observations = body.split("\n").map((l) => l.trim()).filter(Boolean)
    }
    const observationsPath = `people/${slug}/observations.md`
    if (path !== "system/human.md" && tree.includes(observationsPath)) {
      const obsBody = laneBody(prepared.mod, await prepared.repo.show("HEAD", observationsPath))
      for (const line of obsBody.split("\n")) {
        const m = /^- \[\d{4}-\d{2}-\d{2}\]\s+(.+)$/.exec(line.trim())
        if (m?.[1]) observations.push(m[1].replace(/\s*<!--[^>]*-->\s*$/, ""))
      }
    }
    people.push({ slug, entries, observations, records: [] })
  }
  people.sort((a, b) => a.slug.localeCompare(b.slug))
  return { people, total: people.length, source: "core" }
}

async function coreAgreementsLane(agentID: string, explicitAgentDir?: string): Promise<MemoryAgreementsResult | null> {
  const prepared = await coreLaneRepo(agentID, explicitAgentDir)
  if (!prepared || typeof prepared.mod.agreementItemsOf !== "function") return null
  let content: string | undefined
  if (typeof prepared.mod.readAgreementsAt === "function") {
    content = await prepared.mod.readAgreementsAt(prepared.repo, "HEAD").catch(() => undefined)
  } else {
    const tree = await prepared.repo.lsTree("HEAD").catch(() => [] as string[])
    content = tree.includes("system/agreements.md")
      ? await prepared.repo.show("HEAD", "system/agreements.md").catch(() => undefined)
      : undefined
  }
  if (content === undefined) return null
  const items: MemoryAgreementItem[] = prepared.mod.agreementItemsOf(content).map((item) => ({
    id: item.id,
    scope: item.scope,
    by: item.by,
    text: item.text,
    n: item.n,
    ...(item.since ? { since: item.since } : {}),
    ...(item.last ? { last: item.last } : {}),
    status: item.status,
  }))
  return { items, total: items.length, source: "core" }
}

function isSyntheticCall(args: Record<string, unknown>): boolean {
  return args["__synthetic"] === true
}
const SYNTHETIC_REFUSAL = "refused: synthetic memory writes are not allowed (__synthetic=true)"

function stringArg(args: Record<string, unknown>, key: string): string { const value = args[key]; return typeof value === "string" ? value : "" }
function tagsArg(args: Record<string, unknown>): string[] {
  const value = args["tags"]
  return Array.isArray(value) ? value.filter((t: unknown): t is string => typeof t === "string") : []
}
function limitArg(args: Record<string, unknown>): number | undefined {
  const value = args["limit"]
  return typeof value === "number" && Number.isFinite(value) ? value : undefined
}
function agentOf(ctx: ToolContext): string { const agent = ctx.agent; return typeof agent === "string" && agent.trim() ? agent : "default" }
function stringField(input: unknown, ...keys: string[]): string | undefined {
  if (!input || typeof input !== "object") return undefined
  const rec = input as Record<string, unknown>
  for (const key of keys) {
    const value = rec[key]
    if (typeof value === "string" && value.length > 0) return value
  }
  return undefined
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
    if (Array.isArray(parts)) parts.push(part)
    else holder["parts"] = [part]
    return true
  }
  messages.push({ parts: [part] })
  return true
}

export function createMemoryFeature(engine?: MemoryEnginePort, depth?: MemoryDepthPort): MicroFeature {
  return defineFeature<Record<string, unknown>>({
    name: "memory",
    apiVersion: 1,
    provides: ["memory"],
    // Command claims are claims-only in V1 (no handler dispatch in init).
    // Mapping to real tools/depth ops behind them in this plugin:
    // /memory->memory_list, /init->memory_remember (repo auto-init on first
    // remember; imperative, synthetic-guarded), /doctor->doctor (lifecycle
    // tool; generic plugin doctor, NOT Senpi memory-health/repair),
    // /search->memory_search, /remember->memory_remember,
    // /reflect->memory_reflect, /dream->memory_dream, /facts->memory_facts,
    // /memfs->memory_palace (GitMemoryRepo committed-tree census),
    // /memory-repository->memory_palace (same committed repo tree),
    // /people->memory_people, /agreements->memory_agreements,
    // /palace->memory_palace. NOT claimed (no mechanism here): /sleeptime
    // (resolved memory settings view) and /recompile (prompt-cache bust).
    claims: {
      tools: [
        "memory_remember",
        "memory_search",
        "memory_recall",
        "memory_list",
        "memory_reflect",
        "memory_dream",
        "memory_palace",
        "memory_facts",
        "memory_people",
        "memory_agreements",
      ],
      commands: [
        "/memory",
        "/init",
        "/doctor",
        "/search",
        "/remember",
        "/reflect",
        "/dream",
        "/facts",
        "/memfs",
        "/memory-repository",
        "/people",
        "/agreements",
        "/palace",
      ],
    },
    async init(ctx) {
      const fallback = new JsonlMemoryEngine(ctx.paths?.agentDir)
      let active: MemoryEnginePort | undefined = engine
      let degradedReason: string | undefined
      const degrade = (reason: string): MemoryEnginePort => {
        if (degradedReason === undefined) {
          degradedReason = reason
          ctx.services.set("memory.degraded", degradedReason)
        }
        active = fallback
        ctx.services.set("memory", fallback)
        return fallback
      }
      const resolveEngine = async (): Promise<MemoryEnginePort> => {
        if (active) return active
        if (await isMemoryCoreAvailable()) {
          active = new MemoryCoreEngine(ctx.paths?.agentDir)
          ctx.services.set("memory", active)
          return active
        }
        return degrade("memory-core unavailable; falling back to JsonlMemoryEngine")
      }
      const delegate = async <T>(op: (target: MemoryEnginePort) => Promise<T>): Promise<T> => {
        const target = engine ?? (await resolveEngine())
        try {
          return await op(target)
        } catch (error) {
          if (engine || !(error instanceof MemoryCoreUnavailableError)) throw error
          return op(degrade(error.message))
        }
      }
      const eng: MemoryEnginePort = engine ?? {
        remember: (agentID, text, tags) => delegate((target) => target.remember(agentID, text, tags)),
        search: (agentID, query, limit) => delegate((target) => target.search(agentID, query, limit)),
        list: (agentID) => delegate((target) => target.list(agentID)),
        recall: (agentID, id) => delegate((target) => target.recall(agentID, id)),
        recallCorpus: (agentID) =>
          delegate(async (target) =>
            typeof target.recallCorpus === "function"
              ? target.recallCorpus(agentID)
              : (await target.list(agentID)).filter((r) => r.id.length > 0 && r.text.trim().length > 0).map(recallDocumentOf),
          ),
      }
      ctx.services.set("memory", eng)
      // Depth port selection mirrors engine selection: an injected depth port wins;
      // otherwise core (when memory-core is importable) composed per-operation with a
      // local fallback over the SAME concrete engine the tools wrote through, so
      // palace/reflect/dream read the store remember actually used. An injected engine
      // selects the local fallback over that engine.
      let depthActive: MemoryDepthPort | undefined = depth
      const resolveDepth = async (): Promise<MemoryDepthPort> => {
        if (depthActive) return depthActive
        const concrete = engine ?? (await resolveEngine())
        const local = new JsonlDepthAdapter(concrete)
        const generateCandidate = ctx.services.get("generate-text")
        const generateText = typeof generateCandidate === "function"
          ? (generateCandidate as (prompt: string) => Promise<string>)
          : undefined
        depthActive =
          !engine && (await isMemoryCoreAvailable())
            ? composeMemoryDepth(
                new MemoryCoreDepthAdapter(ctx.paths?.agentDir, { generateText, services: ctx.services }),
                local,
              )
            : local
        ctx.services.set("memory.depth", depthActive)
        return depthActive
      }
      // Facts/people/agreements lanes: real core repo files first (only when
      // no engine was injected, mirroring depth selection), otherwise a
      // labelled local grouping over the active engine records.
      const factsLane = async (agentID: string): Promise<MemoryFactsResult> => {
        if (!engine) {
          const core = await coreFactsLane(agentID, ctx.paths?.agentDir).catch(() => null)
          if (core) return core
        }
        const records = await eng.list(agentID)
        const tagged = records.filter((r) => r.tags.some((t) => t === "fact" || t === "facts"))
        const items: MemoryFactItem[] = (tagged.length > 0 ? tagged : records).map((r) => ({
          id: r.id, text: r.text, tags: [...r.tags], createdAt: r.createdAt,
        }))
        return {
          items,
          total: items.length,
          source: "local-fallback",
          reason: engine
            ? "injected engine: local grouping over active engine records (no core facts lane)"
            : "core facts lane (notes/facts/*.md at HEAD) absent/empty; local grouping over active engine records (not a core facts extraction run)",
        }
      }
      const peopleLane = async (agentID: string): Promise<MemoryPeopleResult> => {
        if (!engine) {
          const core = await corePeopleLane(agentID, ctx.paths?.agentDir).catch(() => null)
          if (core) return core
        }
        const records = await eng.list(agentID)
        const bySlug = new Map<string, MemoryRecord[]>()
        for (const record of records) {
          const tag = record.tags.find((t) => /^(?:people|person):.+/.test(t))
          if (!tag) continue
          const slug = tag.slice(tag.indexOf(":") + 1).trim().toLowerCase()
          if (!slug) continue
          bySlug.set(slug, [...(bySlug.get(slug) ?? []), record])
        }
        const people: MemoryPersonSummary[] = [...bySlug.entries()]
          .sort(([a], [b]) => a.localeCompare(b))
          .map(([slug, recs]) => ({
            slug,
            entries: [],
            observations: recs.map((r) => r.text),
            records: recs,
          }))
        return {
          people,
          total: people.length,
          source: "local-fallback",
          reason: engine
            ? "injected engine: local grouping of people-tagged active engine records (no core people cards)"
            : "core people lane (people/<slug>/card.md, system/human.md at HEAD) absent; local grouping of people-tagged active engine records (people:<slug>)",
        }
      }
      const agreementsLane = async (agentID: string): Promise<MemoryAgreementsResult> => {
        if (!engine) {
          const core = await coreAgreementsLane(agentID, ctx.paths?.agentDir).catch(() => null)
          if (core) return core
        }
        const records = await eng.list(agentID)
        const items: MemoryAgreementItem[] = records
          .filter((r) => r.tags.some((t) => t === "agreement" || t === "agreements"))
          .map((r) => ({
            id: r.id, scope: "global", by: "agent", text: r.text, n: 0,
            ...(r.createdAt ? { since: r.createdAt } : {}),
            status: "active",
          }))
        return {
          items,
          total: items.length,
          source: "local-fallback",
          reason: engine
            ? "injected engine: local grouping of agreement-tagged active engine records (no core agreements ledger)"
            : "core agreements lane (system/agreements.md at HEAD) absent; local grouping of agreement-tagged active engine records",
        }
      }
      const agentBySession = new Map<string, string>()
      const noteAgent = (toolCtx: ToolContext): string => {
        const agentID = agentOf(toolCtx)
        if (toolCtx.sessionID) agentBySession.set(toolCtx.sessionID, agentID)
        return agentID
      }
      const tools: Record<string, V1ToolDefinition> = {
        memory_remember: {
          description: "Store a memory for the current agent. Refuses synthetic-flagged calls (__synthetic=true): imperative memory writes must not ride synthetic injection.",
          args: { type: "object", properties: { text: { type: "string" }, tags: { type: "array", items: { type: "string" } }, __synthetic: { type: "boolean" } }, required: ["text"] },
          async execute(args, toolCtx) {
            if (isSyntheticCall(args)) return { error: SYNTHETIC_REFUSAL }
            const text = stringArg(args, "text")
            if (!text.trim()) return { error: "text is required" }
            const { id } = await eng.remember(noteAgent(toolCtx), text, tagsArg(args))
            return { id }
          },
        },
        memory_search: {
          description: "Search memories by token overlap.",
          args: { type: "object", properties: { query: { type: "string" }, limit: { type: "number" } }, required: ["query"] },
          async execute(args, toolCtx) {
            const query = stringArg(args, "query")
            if (!query.trim()) return { error: "query is required" }
            return eng.search(noteAgent(toolCtx), query, limitArg(args))
          },
        },
        memory_recall: {
          description: "Recall one memory by id.",
          args: { type: "object", properties: { id: { type: "string" } }, required: ["id"] },
          async execute(args, toolCtx) {
            const id = stringArg(args, "id")
            if (!id) return { error: "id is required" }
            return eng.recall(noteAgent(toolCtx), id)
          },
        },
        memory_list: {
          description: "List all memories for the current agent.",
          args: { type: "object", properties: {} },
          async execute(_args, toolCtx) {
            return eng.list(noteAgent(toolCtx))
          },
        },
        memory_reflect: {
          description:
            "Reflect on memories: core reflection when usable headless, otherwise an honest local dedupe of identical texts over the active engine (source marks which ran). Refuses __synthetic=true (it deletes duplicates).",
          args: { type: "object", properties: { __synthetic: { type: "boolean" } } },
          async execute(args, toolCtx) {
            if (isSyntheticCall(args)) return { error: SYNTHETIC_REFUSAL }
            return (await resolveDepth()).reflect(noteAgent(toolCtx))
          },
        },
        memory_dream: {
          description:
            "Dream over memories: core dream when usable headless, otherwise a synthetic-local summary explicitly labelled as not a core dream run (source marks which ran). Refuses __synthetic=true.",
          args: { type: "object", properties: { __synthetic: { type: "boolean" } } },
          async execute(args, toolCtx) {
            if (isSyntheticCall(args)) return { error: SYNTHETIC_REFUSAL }
            return (await resolveDepth()).dream(noteAgent(toolCtx))
          },
        },
        memory_palace: {
          description:
            "Palace view of memories: rooms (committed-tree directories via memory-core, or first-tag groups locally) with counts and total.",
          args: { type: "object", properties: {} },
          async execute(_args, toolCtx) {
            return (await resolveDepth()).palace(noteAgent(toolCtx))
          },
        },
        memory_facts: {
          description:
            "Durable facts for the current agent: notes/facts/*.md at committed HEAD via memory-core when present (source=core), otherwise fact-tagged (or all) active engine records grouped locally (source=local-fallback, not a core facts extraction run).",
          args: { type: "object", properties: { limit: { type: "number" } } },
          async execute(args, toolCtx) {
            const result = await factsLane(noteAgent(toolCtx))
            const limit = limitArg(args)
            if (limit === undefined) return result
            const cap = Math.min(MAX_LIMIT, Math.max(0, Math.floor(limit)))
            return { ...result, items: result.items.slice(0, cap), total: Math.min(result.total, cap) }
          },
        },
        memory_people: {
          description:
            "People for the current agent: people/<slug>/card.md + system/human.md at committed HEAD parsed with core parsePeopleCard when present (source=core), otherwise people:<slug>-tagged active engine records grouped locally (source=local-fallback).",
          args: { type: "object", properties: {} },
          async execute(_args, toolCtx) {
            return peopleLane(noteAgent(toolCtx))
          },
        },
        memory_agreements: {
          description:
            "Working agreements for the current agent: system/agreements.md at committed HEAD parsed with core agreementItemsOf when present (source=core), otherwise agreement-tagged active engine records grouped locally (source=local-fallback).",
          args: { type: "object", properties: {} },
          async execute(_args, toolCtx) {
            return agreementsLane(noteAgent(toolCtx))
          },
        },
      }
      return {
        tools,
        hooks: [
          {
            slot: "request.context.messages",
            mode: "open",
            async handler(input: unknown, output: unknown) {
              const sessionID = stringField(input, "sessionID", "sessionId") ?? "unknown"
              const markerKey = `memory:pin:${sessionID}`
              if (await ctx.storage.get(markerKey)) return
              const agentID = stringField(input, "agent") ?? agentBySession.get(sessionID) ?? "default"
              const recent = (await eng.list(agentID)).slice(-5).reverse()
              const lines = recent.map((r) => `- [${r.id}] ${r.text.replace(/\s+/g, " ").slice(0, 120)}`)
              const text = lines.length > 0 ? `<memory-pin>\n${lines.join("\n")}` : "<memory-pin>\n(no memories yet)"
              if (!appendTextPart(output, text)) return
              await ctx.storage.set(markerKey, true)
            },
          },
        ],
      }
    },
  })
}
