// Memory depth (reflect / dream / palace) behind MemoryDepthPort.
//
// What memory-core actually exports (probed at runtime, @oh-my-opencode/memory-core):
// - Reflection: validateCompletion / integrateValidatedReflection are exported
//   by memory-core, but there is NO headless runner that
//   executes a reflection agent to completion. A real run needs a transcript journal
//   (TranscriptJournal) plus a host-produced worktree tip. This port has neither, so
//   MemoryCoreDepthAdapter.reflect runs a SEMANTIC producer first when a
//   generate-text function is supplied (same resolution as dream below; the
//   services entry is (prompt: string) => Promise<string>): the model is prompted
//   with the committed notes and must return strict JSON merge/delete/rewrite
//   operations, applied in a core reflection worktree, then core
//   validateCompletion + integrateValidatedReflection (mode "auto") merges it
//   back. Generate absent/throwing/unparseable falls back to the DETERMINISTIC
//   producer: exact-duplicate note bodies at HEAD, delete extras in the
//   worktree, same validate + integrate. No Senpi child/journal needed.
// - Dream: no runDream export exists either. MemoryCoreDepthAdapter.dream tries a
//   SEMANTIC producer first when a generate-text function is supplied (constructor
//   opts.generateText, else a services map's "generate-text" entry, resolved at
//   call time): the model is prompted with the unique note bodies plus the current
//   system/learned.md and must return only a concise learned.md. The output is
//   budget-checked (validateDreamTokenBudget) BEFORE integration; over budget
//   discards the worktree unintegrated. Generate absent/throwing/invalid falls
//   back to the deterministic producer (unique note bodies as bullets), same path.
// - Palace: no palace export exists anywhere in memory-core. The core adapter groups
//   the committed tree (GitMemoryRepo.lsTree("HEAD") under buildIdentityPaths) by first
//   path segment; that grouping is port-side, the tree it reads is real core state.
//
// When a core operation is unavailable, composeMemoryDepth falls back per operation to
// JsonlDepthAdapter over the ACTIVE engine's records (the same engine the memory tools
// wrote through). Its reflect is an honest local dedupe of identical texts (real
// removal via engine.remove, so a second call reports no_changes), its dream is a
// synthetic-local summary explicitly labelled as not a core dream run, and its palace
// groups records by first tag (or "general"). Every result carries
// source: "core" | "local-fallback".

import { execFileSync } from "node:child_process"
import { existsSync, mkdirSync, rmSync, writeFileSync } from "node:fs"
import { dirname, join } from "node:path"
import { canonicalAgentDir } from "../kernel/paths.ts"
import { JsonlMemoryEngine, type MemoryEnginePort } from "./memory.ts"
import { MemoryCoreUnavailableError } from "./memory-core-engine.ts"

export type MemoryDepthSource = "core" | "local-fallback"

export interface MemoryReflectResult {
  status: "merged" | "no_changes" | "unavailable"
  merged: number
  source: MemoryDepthSource
  reason?: string
}

export interface MemoryDreamResult {
  status: string
  source: MemoryDepthSource
  summary?: string
  reason?: string
}

export interface MemoryPalaceRoom {
  name: string
  count: number
}

export interface MemoryPalaceResult {
  rooms: MemoryPalaceRoom[]
  total: number
  source: MemoryDepthSource
  reason?: string
}

export interface MemoryDepthPort {
  reflect(agentID: string): Promise<MemoryReflectResult>
  dream(agentID: string): Promise<MemoryDreamResult>
  palace(agentID: string): Promise<MemoryPalaceResult>
}

/**
 * Host text generation for semantic dream: takes the full prompt (the
 * "generate-text" service takes a bare string; this adapter always passes a
 * string, system instructions folded in, since the host generate surface has
 * no separate system channel) and resolves to generated text. May resolve to a bare string
 * or to a host-shaped object carrying text ({text}, {data:{text}}, {content},
 * choices...); extraction is liberal, anything without text counts as invalid.
 * This is the shape the "generate-text" service registers.
 */
export type MemoryGenerateTextFn = (input: string | { prompt: string; system?: string }) => Promise<unknown> | unknown

/** Alias matching the generate-text service type re-exported via memory.ts. */
export type GenerateTextFn = MemoryGenerateTextFn
/** Alias matching the generate-text service type re-exported via memory.ts. */
export type GenerateTextFunction = MemoryGenerateTextFn

export interface MemoryCoreDepthAdapterOptions {
  /** Direct generate function (or a {text}/{generateText} shaped host object). */
  generateText?: MemoryGenerateTextFn | { text?: unknown; generateText?: unknown } | unknown
  /** Service registry; the "generate-text" entry is read at dream() time. */
  services?: Map<string, unknown> | Record<string, unknown>
}

/** Memory engines that can really delete a record (dedupe must persist, never fake). */
export interface RemovableMemoryEngine extends MemoryEnginePort {
  remove(agentID: string, id: string): Promise<boolean>
}

function removableOf(engine: MemoryEnginePort): RemovableMemoryEngine | null {
  const candidate = engine as Partial<RemovableMemoryEngine>
  return typeof candidate.remove === "function" ? (candidate as RemovableMemoryEngine) : null
}

function messageOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

function sanitizeAgentID(agentID: string): string {
  const safe = agentID.replace(/[^A-Za-z0-9._-]/g, "_")
  return safe === "" || safe === "." || safe === ".." ? "default" : safe
}

function baseDir(explicitAgentDir?: string): string {
  const envSet = Boolean(
    process.env.OMO_CODING_AGENT_DIR || process.env.SENPI_CODING_AGENT_DIR || process.env.PI_CODING_AGENT_DIR,
  )
  return envSet || !explicitAgentDir ? canonicalAgentDir() : explicitAgentDir
}



async function uniqueNoteEntries(repo: DepthRepoLike): Promise<Array<{ path: string; body: string }>> {
  const paths = (await repo.lsTree("HEAD")).filter((p) => p.startsWith("notes/") && p.endsWith(".md"))
  const seen = new Set<string>()
  const entries: Array<{ path: string; body: string }> = []
  for (const rel of [...paths].sort()) {
    const body = noteBody(await repo.show("HEAD", rel))
    if (!body || seen.has(body)) continue
    seen.add(body)
    entries.push({ path: rel, body })
  }
  return entries
}

async function synthesizeDreamDoc(repo: DepthRepoLike): Promise<string> {
  const entries = await uniqueNoteEntries(repo)
  if (entries.length === 0) return ""
  const bullets = entries.map((entry) => `- ${entry.body.replace(/\s+/g, " ").slice(0, 300)}`)
  return `---\ndescription: Dream synthesis (deterministic producer)\n---\n\n# Learned\n\n${bullets.join("\n")}\n`
}

function dreamTargetTokens(): number {
  const parsed = Number(process.env.OMO_PORT_DREAM_TARGET_TOKENS ?? 8000)
  return Number.isFinite(parsed) && parsed > 0 ? Math.floor(parsed) : 8000
}

function asRecord(value: unknown): Record<string, unknown> | null {
  return value && typeof value === "object" && !Array.isArray(value) ? (value as Record<string, unknown>) : null
}

/** Function (or {text}/{generateText}/{generate} shaped object) out of a candidate; receiver preserved. */
function generateFnFrom(candidate: unknown): MemoryGenerateTextFn | undefined {
  if (typeof candidate === "function") return candidate as MemoryGenerateTextFn
  const rec = asRecord(candidate)
  if (!rec) return undefined
  for (const key of ["text", "generateText", "generate"] as const) {
    const fn = rec[key]
    if (typeof fn === "function") {
      const callable = fn as MemoryGenerateTextFn
      return (prompt) => callable.call(candidate, prompt)
    }
  }
  return undefined
}

function serviceValue(services: unknown, key: string): unknown {
  if (!services || typeof services !== "object") return undefined
  const get = (services as { get?: unknown }).get
  if (typeof get === "function") {
    try {
      return (get as (k: string) => unknown).call(services, key)
    } catch {
      return undefined
    }
  }
  return (services as Record<string, unknown>)[key]
}

function textFromGenerated(result: unknown): string {
  if (typeof result === "string") return result
  if (Array.isArray(result)) {
    for (const part of result) {
      const text = textFromGenerated(part)
      if (text.trim()) return text
    }
    return ""
  }
  const rec = asRecord(result)
  if (!rec) return ""
  for (const key of ["text", "outputText", "data", "content", "message", "output"] as const) {
    const text = textFromGenerated(rec[key])
    if (text.trim()) return text
  }
  const choices = rec["choices"]
  if (Array.isArray(choices)) {
    for (const choice of choices) {
      const text = textFromGenerated(choice)
      if (text.trim()) return text
    }
  }
  return ""
}

const DREAM_FRONTMATTER = "---\ndescription: Dream synthesis\n---"

/** Output must be the markdown doc itself: unwrap a sole fence, prepend frontmatter when absent. */
function withDreamFrontmatter(raw: string): string {
  let text = raw.trim()
  const fenced = /^```[a-zA-Z0-9_-]*\s*\n([\s\S]*?)\n```\s*$/.exec(text)
  if (fenced?.[1]?.trim()) text = fenced[1].trim()
  if (/^---[ \t]*\r?\n[\s\S]*?\r?\n---[ \t]*(\r?\n|$)/.test(text)) return text.endsWith("\n") ? text : `${text}\n`
  return `${DREAM_FRONTMATTER}\n\n${text}\n`
}

function mkdirNear(dir: string, rel: string): void {
  mkdirSync(join(dir, rel), { recursive: true })
}

function writeNear(dir: string, rel: string, content: string): void {
  mkdirSync(dirname(join(dir, rel)), { recursive: true })
  writeFileSync(join(dir, rel), content, "utf8")
}

function noteBody(content: string): string {
  const withoutFrontmatter = content.replace(/^---[\s\S]*?---\s*/, "")
  return withoutFrontmatter.replace(/<!-- omo-port-memory [^>]*-->\s*/g, "").trim()
}

async function findDuplicateNotes(repo: DepthRepoLike): Promise<string[]> {
  const paths = (await repo.lsTree("HEAD")).filter((p) => p.startsWith("notes/") && p.endsWith(".md"))
  const byBody = new Map<string, string[]>()
  for (const rel of [...paths].sort()) {
    const body = noteBody(await repo.show("HEAD", rel))
    if (!body) continue
    byBody.set(body, [...(byBody.get(body) ?? []), rel])
  }
  return [...byBody.values()].flatMap((group) => group.slice(1)).sort()
}

// --- semantic reflect producer (generate-text -> strict JSON operations) ---

type SemanticOperation =
  | { op: "merge_into"; from: string[]; into: string; content: string; description?: string }
  | { op: "delete"; path: string }
  | { op: "rewrite"; path: string; content: string; description?: string }

interface CommittedNote {
  path: string
  raw: string
  body: string
}

async function listCommittedNotes(repo: DepthRepoLike): Promise<CommittedNote[]> {
  const paths = (await repo.lsTree("HEAD")).filter((p) => p.startsWith("notes/") && p.endsWith(".md"))
  const notes: CommittedNote[] = []
  for (const rel of [...paths].sort()) {
    const raw = await repo.show("HEAD", rel)
    notes.push({ path: rel, raw, body: noteBody(raw) })
  }
  return notes
}

function isSafeNotePath(value: unknown): value is string {
  return (
    typeof value === "string" &&
    value.startsWith("notes/") &&
    value.endsWith(".md") &&
    value.length > "notes/.md".length &&
    !value.includes("..") &&
    !value.includes("\\") &&
    !value.startsWith("/")
  )
}

function frontmatterBlock(content: string): string | null {
  const match = /^---\r?\n[\s\S]*?\r?\n---\r?\n?/.exec(content)
  return match ? match[0] : null
}

function metaCommentOf(content: string): string | null {
  const match = /<!-- omo-port-memory [^>]*-->/.exec(content)
  return match ? match[0] : null
}

/**
 * Render a semantic op's content as a full note file: frontmatter the op itself
 * provides (inline block or description) wins, otherwise the target note's
 * original frontmatter is preserved; the target's omo-port-memory meta comment
 * is carried over when the op content does not already carry one.
 */
function renderSemanticNote(originalRaw: string, content: string, description?: string): string {
  let body = content.trim()
  let frontmatter = frontmatterBlock(body)
  if (frontmatter) body = body.slice(frontmatter.length).trim()
  if (!frontmatter && description?.trim()) {
    frontmatter = `---\ndescription: ${description.replace(/\s+/g, " ").trim().slice(0, 1024)}\n---\n`
  }
  if (!frontmatter) frontmatter = frontmatterBlock(originalRaw)
  const meta = /<!-- omo-port-memory [^>]*-->/.test(body) ? null : metaCommentOf(originalRaw)
  const parts: string[] = []
  if (frontmatter) parts.push(frontmatter.trim())
  if (body) parts.push(body)
  if (meta) parts.push(meta)
  return `${parts.join("\n\n")}\n`
}

function buildSemanticReflectPrompt(notes: CommittedNote[]): string {
  const sections = notes.map((note) => `### ${note.path}\n${note.body.slice(0, 2000)}`).join("\n\n")
  return [
    "You are performing semantic memory reflection over a long-term memory store.",
    "Merge related or overlapping notes into one, rewrite notes for clarity, and delete notes fully subsumed by a merged target.",
    "Output STRICT JSON only. No markdown fences, no commentary, no prose outside the JSON object.",
    'Shape: {"operations":[{"op":"merge_into","from":["notes/a.md","notes/b.md"],"into":"notes/a.md","content":"complete merged note body"},{"op":"delete","path":"notes/b.md"},{"op":"rewrite","path":"notes/a.md","content":"complete rewritten note body"}]}',
    "merge_into: content is the complete merged body for the into note; from lists every source note being merged (include into itself when it is one of the sources).",
    "delete: only when the note is fully redundant and no merged target needs to carry its content separately.",
    "rewrite: content is the complete new body for that note.",
    "Use only paths listed below. If nothing should change, output {\"operations\":[]}.",
    "",
    "Notes:",
    sections,
  ].join("\n")
}

/** Defensive parse: extract the JSON object substring, keep only well-formed ops over known safe note paths. */
function parseSemanticOperations(
  rawText: string,
  knownPaths: ReadonlySet<string>,
): { operations: SemanticOperation[] } | { error: string } {
  const start = rawText.indexOf("{")
  const end = rawText.lastIndexOf("}")
  if (start < 0 || end <= start) return { error: "no JSON object found in generate output" }
  let parsed: unknown
  try {
    parsed = JSON.parse(rawText.slice(start, end + 1)) as unknown
  } catch (error) {
    return { error: `JSON parse failed: ${messageOf(error)}` }
  }
  const record = asRecord(parsed)
  const rawOps = record?.["operations"]
  if (!Array.isArray(rawOps)) return { error: "generate output has no operations array" }
  const operations: SemanticOperation[] = []
  for (const rawOp of rawOps) {
    const opRec = asRecord(rawOp)
    if (!opRec) continue
    const description = typeof opRec["description"] === "string" ? (opRec["description"] as string) : undefined
    if (opRec["op"] === "merge_into") {
      const fromRaw = opRec["from"]
      const from = Array.isArray(fromRaw)
        ? fromRaw.filter((p): p is string => isSafeNotePath(p) && knownPaths.has(p))
        : []
      const into = isSafeNotePath(opRec["into"]) ? (opRec["into"] as string) : undefined
      const content = typeof opRec["content"] === "string" ? (opRec["content"] as string) : ""
      if (from.length === 0 || !into || !content.trim()) continue
      operations.push({ op: "merge_into", from: [...new Set(from)], into, content, ...(description ? { description } : {}) })
    } else if (opRec["op"] === "delete") {
      const path = isSafeNotePath(opRec["path"]) ? (opRec["path"] as string) : undefined
      if (!path || !knownPaths.has(path)) continue
      operations.push({ op: "delete", path })
    } else if (opRec["op"] === "rewrite") {
      const path = isSafeNotePath(opRec["path"]) ? (opRec["path"] as string) : undefined
      const content = typeof opRec["content"] === "string" ? (opRec["content"] as string) : ""
      if (!path || !knownPaths.has(path) || !content.trim()) continue
      operations.push({ op: "rewrite", path, content, ...(description ? { description } : {}) })
    }
  }
  return { operations }
}

function rmNear(dir: string, rel: string): void {
  rmSync(join(dir, rel), { force: true })
}

function gitOut(cwd: string, args: string[]): string {
  return execFileSync("git", args, { cwd, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] })
}

function gitIn(cwd: string, args: string[]): void {
  gitOut(cwd, args)
}

function sortRooms(rooms: MemoryPalaceRoom[]): MemoryPalaceRoom[] {
  return rooms.sort((a, b) => b.count - a.count || a.name.localeCompare(b.name))
}

// --- dynamic memory-core surface (only the pieces this port can honestly use) ---

interface DepthRepoLike {
  dir: string
  head(): Promise<string | null>
  lsTree(revision?: string, path?: string): Promise<string[]>
  show(revision: string, path: string): Promise<string>
}

interface MemoryCoreDepthModule {
  GitMemoryRepo?: new (options: { dir: string; agentId: string }) => DepthRepoLike
  buildIdentityPaths?: (memoryRoot: string, id: string) => { repo: string; locks: string; runtime: string }
  createReflectionWorktree?: (repo: DepthRepoLike, runId: string, worktreesDir: string) => Promise<Record<string, unknown>>
  validateCompletion?: (worktree: unknown, base: string, exec?: unknown) => Promise<{ status: string; tipSha?: string; changedPaths?: readonly string[]; detail?: string }>
  integrateValidatedReflection?: (worktree: unknown, input: Record<string, unknown>) => Promise<{ outcome: string; integrationSha?: string; detail?: string }>
  cleanupReflectionWorktree?: (worktree: unknown) => Promise<unknown>
  createLockRecord?: (purpose: string) => Promise<unknown>
  withLock?: <T>(path: string, record: unknown, operation: () => Promise<T>, options?: { waitTimeoutMs?: number }) => Promise<T>
  memoryWriterLockPath?: (locksDir: string) => string
  validateDreamTokenBudget?: (input: { origin: "manual" | "idle" | "shutdown" | "pressure"; totalTokens: number; targetTokens: number }) => { status: string }
}

let depthModulePromise: Promise<MemoryCoreDepthModule> | undefined

function loadDepthModule(): Promise<MemoryCoreDepthModule> {
  depthModulePromise ??= import("@oh-my-opencode/memory-core")
    .then((mod) => mod as unknown as MemoryCoreDepthModule)
    .catch((error: unknown) => {
      depthModulePromise = undefined
      throw new MemoryCoreUnavailableError(`@oh-my-opencode/memory-core unavailable: ${messageOf(error)}`, {
        cause: error,
      })
    })
  return depthModulePromise
}

interface PreparedDepthRepo {
  repo: DepthRepoLike
  safe: string
  locks: string
  runtime: string
}

export class MemoryCoreDepthAdapter implements MemoryDepthPort {
  private readonly explicitAgentDir?: string
  private readonly generateTextCandidate: unknown
  private readonly servicesCandidate: unknown

  /**
   * Accepts the agent dir plus a semantic-dream generate source in any of these
   * shapes (feature-detected at runtime, resolved per dream() call):
   * - (agentDir?, services?: Map<string, unknown>, opts?: {generateText})
   * - (agentDir?, opts?: {generateText, services?})
   * - (opts?: {generateText}, services?: Map<string, unknown>)
   * opts.generateText wins; otherwise the services map's "generate-text" entry;
   * neither present means the deterministic dream producer runs.
   */
  constructor(
    explicitAgentDirOrOpts?: string | MemoryCoreDepthAdapterOptions | Map<string, unknown>,
    servicesOrOpts?: Map<string, unknown> | MemoryCoreDepthAdapterOptions | MemoryGenerateTextFn,
    opts?: MemoryCoreDepthAdapterOptions | Map<string, unknown>,
  ) {
    let agentDir: string | undefined
    let generateText: unknown
    let services: unknown
    const visit = (arg: unknown): void => {
      if (typeof arg === "string") {
        agentDir ??= arg
        return
      }
      if (typeof arg === "function") {
        generateText ??= arg
        return
      }
      if (arg instanceof Map) {
        services ??= arg
        return
      }
      const rec = asRecord(arg)
      if (!rec) return
      if (rec["generateText"] !== undefined) generateText ??= rec["generateText"]
      if (rec["services"] !== undefined) services ??= rec["services"]
      if ("generate-text" in rec) services ??= arg
      else if (generateText === undefined && typeof rec["text"] === "function") generateText ??= arg
    }
    visit(explicitAgentDirOrOpts)
    visit(servicesOrOpts)
    visit(opts)
    this.explicitAgentDir = agentDir
    this.generateTextCandidate = generateText
    this.servicesCandidate = services
  }

  /** opts.generateText when present, else services "generate-text"; undefined when neither. */
  private resolveGenerateText(): MemoryGenerateTextFn | undefined {
    return (
      generateFnFrom(this.generateTextCandidate) ??
      generateFnFrom(serviceValue(this.servicesCandidate, "generate-text")) ??
      generateFnFrom(serviceValue(this.servicesCandidate, "generateText"))
    )
  }

  /** Semantic synthesis; "" when no generate source exists, throws when generation is unusable. */
  private async semanticDreamDoc(repo: DepthRepoLike, targetTokens: number): Promise<string> {
    const generate = this.resolveGenerateText()
    if (!generate) return ""
    const entries = await uniqueNoteEntries(repo)
    if (entries.length === 0) return ""
    let current = ""
    try {
      current = await repo.show("HEAD", "system/learned.md")
    } catch {
      current = ""
    }
    const prompt = [
      "You are the dream synthesizer for a long-term memory store. You write concise, durable learned guidance, not a transcript summary.",
      "",
      `Write a concise system/learned.md that fits at most ${targetTokens * 4} characters (about ${targetTokens} tokens).`,
      "Synthesize recurring patterns, preferences and durable facts across the notes; merge duplicates and drop one-off noise instead of copying the notes.",
      "Output ONLY the markdown document, starting with frontmatter (`---`, `description: Dream synthesis`, `---`). No preamble, no code fence, no commentary.",
      "",
      "## Current system/learned.md",
      current.trim() || "(none)",
      "",
      "## Notes (unique bodies)",
      ...entries.map((entry) => `- ${entry.path}: ${entry.body.replace(/\s+/g, " ")}`),
    ].join("\n")
    const text = textFromGenerated(await generate(prompt)).trim()
    if (!text) throw new Error("generate returned no text")
    return withDreamFrontmatter(text)
  }

  /**
   * Semantic reflect producer: prompt generate-text with the committed notes,
   * apply its strict-JSON operations in a core reflection worktree, then let
   * core validate + auto-integrate. Generate absent/throwing/unparseable (or a
   * note scan failure) reports {kind:"fallback"} so reflect() runs the
   * deterministic dedupe producer instead; worktree/validation/integration
   * failures after usable operations are terminal core results.
   */
  private async trySemanticReflect(
    mod: MemoryCoreDepthModule,
    prepared: PreparedDepthRepo,
    generate: MemoryGenerateTextFn,
  ): Promise<{ kind: "done"; result: MemoryReflectResult } | { kind: "fallback"; reason: string }> {
    let notes: CommittedNote[]
    try {
      notes = await listCommittedNotes(prepared.repo)
    } catch (error) {
      return {
        kind: "fallback",
        reason: `semantic reflect via generate note scan failed: ${messageOf(error)}; falling back to deterministic dedupe (fallback)`,
      }
    }
    if (notes.length === 0) {
      return {
        kind: "fallback",
        reason: "semantic reflect via generate skipped: no notes at HEAD; falling back to deterministic dedupe (fallback)",
      }
    }
    const knownPaths = new Set(notes.map((note) => note.path))
    const prompt = buildSemanticReflectPrompt(notes)
    let rawText: string
    try {
      rawText = textFromGenerated(await generate(prompt))
    } catch (error) {
      return {
        kind: "fallback",
        reason: `semantic reflect via generate failed: ${messageOf(error)}; falling back to deterministic dedupe (fallback)`,
      }
    }
    const parsed = parseSemanticOperations(rawText, knownPaths)
    if ("error" in parsed || parsed.operations.length === 0) {
      const detail = "error" in parsed ? parsed.error : "operations array empty after validation"
      return {
        kind: "fallback",
        reason: `semantic reflect via generate returned unusable operations (${detail}); falling back to deterministic dedupe (fallback)`,
      }
    }
    const operations = parsed.operations
    const runId = `omo-port-reflect-semantic-${Date.now()}`
    let wt: Record<string, unknown> | undefined
    try {
      wt = await mod.createReflectionWorktree!(prepared.repo, runId, join(prepared.runtime, "reflection-worktrees"))
      const wtDir = String(wt["dir"])
      const rawByPath = new Map(notes.map((note) => [note.path, note.raw]))
      let mergedCount = 0
      for (const operation of operations) {
        if (operation.op === "merge_into") {
          writeNear(wtDir, operation.into, renderSemanticNote(rawByPath.get(operation.into) ?? "", operation.content, operation.description))
          const mergedAway = operation.from.filter((p) => p !== operation.into)
          for (const rel of mergedAway) rmNear(wtDir, rel)
          mergedCount += Math.max(1, mergedAway.length)
        } else if (operation.op === "delete") {
          rmNear(wtDir, operation.path)
          mergedCount += 1
        } else {
          writeNear(wtDir, operation.path, renderSemanticNote(rawByPath.get(operation.path) ?? "", operation.content, operation.description))
          mergedCount += 1
        }
      }
      gitIn(wtDir, ["add", "-A"])
      if (!gitOut(wtDir, ["status", "--porcelain"]).trim()) {
        return {
          kind: "done",
          result: { status: "no_changes", merged: 0, source: "core", reason: "semantic reflect via generate: operations produced no changes at HEAD" },
        }
      }
      gitIn(wtDir, ["-c", "user.name=omo-opencode-port", "-c", "user.email=port@omo.local", "commit", "-m", "reflect: semantic merge via generate"])
      const base = String(wt["baseSha"])
      const validation = await mod.validateCompletion!(wt, base, wt["exec"])
      if (validation.status === "no_changes") {
        return {
          kind: "done",
          result: { status: "no_changes", merged: 0, source: "core", reason: "semantic reflect via generate: core validation: no_changes" },
        }
      }
      if (validation.status !== "valid" || !validation.tipSha) {
        return {
          kind: "done",
          result: { status: "unavailable", merged: 0, source: "core", reason: `semantic reflect via generate: core validation refused: ${validation.detail ?? validation.status}` },
        }
      }
      const locks = prepared.locks
      const withWriterLock = async <T>(operation: () => Promise<T>): Promise<T> => {
        const record = await mod.createLockRecord!(`reflection (${prepared.safe})`)
        return mod.withLock!(mod.memoryWriterLockPath!(locks), record, operation, { waitTimeoutMs: 5_000 })
      }
      const changedPaths = validation.changedPaths ?? operations.flatMap((op) =>
        op.op === "merge_into" ? [op.into, ...op.from] : [op.path],
      )
      const integrated = await mod.integrateValidatedReflection!(wt, {
        mode: "auto", runId, summary: "omo-port semantic reflect via generate",
        validated: { tipSha: validation.tipSha, changedPaths },
        withWriterLock,
      })
      if (integrated.outcome !== "merged") {
        return {
          kind: "done",
          result: { status: "unavailable", merged: 0, source: "core", reason: `semantic reflect via generate: core integration outcome=${integrated.outcome}: ${integrated.detail ?? ""}`.trim() },
        }
      }
      return {
        kind: "done",
        result: {
          status: "merged", merged: mergedCount, source: "core",
          reason: `semantic reflect via generate: core reflection integrated (tip ${validation.tipSha.slice(0, 12)}, integration ${String(integrated.integrationSha ?? "").slice(0, 12)}): applied ${operations.length} operation(s), merged ${mergedCount} note(s)`,
        },
      }
    } catch (error) {
      return {
        kind: "done",
        result: { status: "unavailable", merged: 0, source: "core", reason: `semantic reflect via generate failed: ${messageOf(error)}` },
      }
    } finally {
      if (wt) await mod.cleanupReflectionWorktree!(wt).catch(() => {})
    }
  }

  private async committedRepo(
    mod: MemoryCoreDepthModule,
    agentID: string,
  ): Promise<PreparedDepthRepo | null> {
    if (typeof mod.GitMemoryRepo !== "function" || typeof mod.buildIdentityPaths !== "function") return null
    const safe = sanitizeAgentID(agentID)
    const paths = mod.buildIdentityPaths(join(baseDir(this.explicitAgentDir), "memory"), safe)
    if (!existsSync(join(paths.repo, ".git"))) return null
    const repo = new mod.GitMemoryRepo({ dir: paths.repo, agentId: safe })
    return (await repo.head().catch(() => null)) ? { repo, safe, locks: paths.locks, runtime: paths.runtime } : null
  }

  async reflect(agentID: string): Promise<MemoryReflectResult> {
    let mod: MemoryCoreDepthModule
    try {
      mod = await loadDepthModule()
    } catch (error) {
      return { status: "unavailable", merged: 0, source: "core", reason: messageOf(error) }
    }
    const producerMissing = (["createReflectionWorktree", "validateCompletion", "integrateValidatedReflection", "cleanupReflectionWorktree", "createLockRecord", "withLock", "memoryWriterLockPath"] as const)
      .filter((name) => typeof mod[name] !== "function")
    if (producerMissing.length > 0) {
      return { status: "unavailable", merged: 0, source: "core", reason: `${producerMissing.join(", ")} not exported by @oh-my-opencode/memory-core; producer unavailable` }
    }
    const prepared = await this.committedRepo(mod, agentID).catch(() => null)
    if (!prepared) {
      return { status: "unavailable", merged: 0, source: "core", reason: "no committed memory-core repo for agent (nothing remembered yet)" }
    }
    // Semantic producer first when generate-text is available; absent/throwing/
    // unparseable generation falls through to the deterministic producer below,
    // with the fallback recorded in fallbackReason (and thus in the result reason).
    let fallbackReason: string | undefined
    const generate = this.resolveGenerateText()
    if (!generate) {
      fallbackReason = "generate unavailable; deterministic dedupe fallback (no generate-text service)"
    } else {
      const semantic = await this.trySemanticReflect(mod, prepared, generate)
      if (semantic.kind === "done") return semantic.result
      fallbackReason = semantic.reason
    }
    const fallbackNote = fallbackReason ? `; ${fallbackReason}` : ""
    // Deterministic producer: find exact-duplicate note bodies at HEAD, delete the
    // extras in a core reflection worktree, then let core validate + integrate.
    let duplicates: string[]
    try {
      duplicates = await findDuplicateNotes(prepared.repo)
    } catch (error) {
      return { status: "unavailable", merged: 0, source: "core", reason: `duplicate scan failed: ${messageOf(error)}${fallbackNote}` }
    }
    if (duplicates.length === 0) {
      return {
        status: "no_changes", merged: 0, source: "core",
        reason: fallbackReason ? `${fallbackReason}; no duplicate note bodies at HEAD` : "no duplicate note bodies at HEAD",
      }
    }
    const runId = `omo-port-reflect-${Date.now()}`
    let wt: Record<string, unknown> | undefined
    try {
      wt = await mod.createReflectionWorktree!(prepared.repo, runId, join(prepared.runtime, "reflection-worktrees"))
      const wtDir = String(wt["dir"])
      for (const rel of duplicates) rmNear(wtDir, rel)
      gitIn(wtDir, ["add", "-A"])
      gitIn(wtDir, ["-c", "user.name=omo-opencode-port", "-c", "user.email=port@omo.local", "commit", "-m", "reflect: dedupe identical notes"])
      const base = String(wt["baseSha"])
      const validation = await mod.validateCompletion!(wt, base, wt["exec"])
      if (validation.status === "no_changes") {
        return { status: "no_changes", merged: 0, source: "core", reason: `core validation: no_changes${fallbackNote}` }
      }
      if (validation.status !== "valid" || !validation.tipSha) {
        return { status: "unavailable", merged: 0, source: "core", reason: `core validation refused: ${validation.detail ?? validation.status}${fallbackNote}` }
      }
      const locks = prepared.locks
      const withWriterLock = async <T>(operation: () => Promise<T>): Promise<T> => {
        const record = await mod.createLockRecord!(`reflection (${prepared.safe})`)
        return mod.withLock!(mod.memoryWriterLockPath!(locks), record, operation, { waitTimeoutMs: 5_000 })
      }
      const integrated = await mod.integrateValidatedReflection!(wt, {
        mode: "auto", runId, summary: "omo-port reflect dedupe",
        validated: { tipSha: validation.tipSha, changedPaths: validation.changedPaths ?? duplicates },
        withWriterLock,
      })
      if (integrated.outcome !== "merged") {
        return { status: "unavailable", merged: 0, source: "core", reason: `core integration outcome=${integrated.outcome}: ${integrated.detail ?? ""}`.trim() + fallbackNote }
      }
      return {
        status: "merged", merged: duplicates.length, source: "core",
        reason: `core reflection integrated (tip ${validation.tipSha.slice(0, 12)}, integration ${String(integrated.integrationSha ?? "").slice(0, 12)}): removed ${duplicates.length} duplicate(s)${fallbackNote}`,
      }
    } catch (error) {
      return { status: "unavailable", merged: 0, source: "core", reason: `reflection producer failed: ${messageOf(error)}${fallbackNote}` }
    } finally {
      if (wt) await mod.cleanupReflectionWorktree!(wt).catch(() => {})
    }
  }

  async dream(agentID: string): Promise<MemoryDreamResult> {
    let mod: MemoryCoreDepthModule
    try {
      mod = await loadDepthModule()
    } catch (error) {
      return { status: "unavailable", source: "core", reason: messageOf(error) }
    }
    const producerMissing = (["createReflectionWorktree", "validateCompletion", "integrateValidatedReflection", "cleanupReflectionWorktree", "createLockRecord", "withLock", "memoryWriterLockPath"] as const)
      .filter((name) => typeof mod[name] !== "function")
    if (producerMissing.length > 0) {
      return { status: "unavailable", source: "core", reason: `${producerMissing.join(", ")} not exported by @oh-my-opencode/memory-core; dream producer unavailable` }
    }
    const prepared = await this.committedRepo(mod, agentID).catch(() => null)
    if (!prepared) {
      return { status: "unavailable", source: "core", reason: "no committed memory-core repo for agent (nothing remembered yet)" }
    }
    // Dream producer: semantic synthesis via a supplied generate-text function
    // when available; deterministic synthesis (unique note bodies) otherwise or
    // when generation is absent/throwing/invalid. Either way the doc lands in a
    // core worktree, is budget-checked BEFORE integration, then auto-integrated.
    const target = dreamTargetTokens()
    let synthesis = ""
    let semantic = false
    let semanticFailure: string | undefined
    try {
      const semanticDoc = await this.semanticDreamDoc(prepared.repo, target)
      if (semanticDoc) {
        synthesis = semanticDoc
        semantic = true
      }
    } catch (error) {
      semanticFailure = messageOf(error).slice(0, 200)
    }
    if (!synthesis) {
      try {
        synthesis = await synthesizeDreamDoc(prepared.repo)
      } catch (error) {
        return { status: "unavailable", source: "core", reason: `dream synthesis failed: ${messageOf(error)}` }
      }
    }
    if (!synthesis.trim()) {
      return { status: "no_changes", source: "core", summary: synthesis, reason: "no note content to dream from" }
    }
    const runId = `omo-port-dream-${Date.now()}`
    let wt: Record<string, unknown> | undefined
    try {
      wt = await mod.createReflectionWorktree!(prepared.repo, runId, join(prepared.runtime, "reflection-worktrees"))
      const wtDir = String(wt["dir"])
      mkdirNear(wtDir, "system")
      writeNear(wtDir, "system/learned.md", synthesis)
      gitIn(wtDir, ["add", "-A"])
      gitIn(wtDir, ["-c", "user.name=omo-opencode-port", "-c", "user.email=port@omo.local", "commit", "-m", "dream: synthesize system/learned.md"])
      const base = String(wt["baseSha"])
      const validation = await mod.validateCompletion!(wt, base, wt["exec"])
      if (validation.status === "no_changes") {
        return { status: "no_changes", source: "core", summary: synthesis, reason: "core validation: no_changes (learned.md already current)" }
      }
      if (validation.status !== "valid" || !validation.tipSha) {
        return { status: "unavailable", source: "core", reason: `core validation refused: ${validation.detail ?? validation.status}` }
      }
      // Budget gate BEFORE integration: over target discards the worktree
      // (finally cleanup) and integrates nothing.
      const tokens = Math.ceil(synthesis.length / 4)
      const budget = typeof mod.validateDreamTokenBudget === "function"
        ? mod.validateDreamTokenBudget({ origin: "manual", totalTokens: tokens, targetTokens: target })
        : undefined
      const budgetNote = budget ? ` budget=${budget.status} (${tokens}/${target} tokens)` : ` budget=unchecked (${tokens}/${target} tokens)`
      if (budget?.status === "budget_not_met") {
        return {
          status: "budget_not_met", source: "core",
          summary: synthesis.slice(0, 600),
          reason: `${semantic ? "semantic dream via generate" : "core dream"} over token budget:${budgetNote}; worktree discarded, nothing integrated`,
        }
      }
      const locks = prepared.locks
      const withWriterLock = async <T>(operation: () => Promise<T>): Promise<T> => {
        const record = await mod.createLockRecord!(`dream (${prepared.safe})`)
        return mod.withLock!(mod.memoryWriterLockPath!(locks), record, operation, { waitTimeoutMs: 5_000 })
      }
      const integrated = await mod.integrateValidatedReflection!(wt, {
        mode: "auto", runId,
        summary: semantic ? "omo-port semantic dream synthesis" : "omo-port dream synthesis",
        validated: { tipSha: validation.tipSha, changedPaths: validation.changedPaths ?? ["system/learned.md"] },
        withWriterLock,
      })
      if (integrated.outcome !== "merged") {
        return { status: "unavailable", source: "core", reason: `core integration outcome=${integrated.outcome}: ${integrated.detail ?? ""}`.trim() }
      }
      const originNote = semantic
        ? "semantic dream via generate integrated"
        : semanticFailure
          ? `core dream integrated (deterministic synthesis; semantic dream via generate unavailable: ${semanticFailure})`
          : "core dream integrated"
      return {
        status: "merged", source: "core",
        summary: synthesis.slice(0, 600),
        reason: `${originNote} (tip ${validation.tipSha.slice(0, 12)})${budgetNote}`,
      }
    } catch (error) {
      return { status: "unavailable", source: "core", reason: `dream producer failed: ${messageOf(error)}` }
    } finally {
      if (wt) await mod.cleanupReflectionWorktree!(wt).catch(() => {})
    }
  }

  async palace(agentID: string): Promise<MemoryPalaceResult> {
    let mod: MemoryCoreDepthModule
    try {
      mod = await loadDepthModule()
    } catch (error) {
      return { rooms: [], total: 0, source: "core", reason: messageOf(error) }
    }
    if (typeof mod.GitMemoryRepo !== "function" || typeof mod.buildIdentityPaths !== "function") {
      return {
        rooms: [],
        total: 0,
        source: "core",
        reason:
          "palace not exported by @oh-my-opencode/memory-core and GitMemoryRepo/buildIdentityPaths unavailable " +
          "to group the committed tree",
      }
    }
    const prepared = await this.committedRepo(mod, agentID).catch(() => null)
    if (!prepared) return { rooms: [], total: 0, source: "core" }
    const tree = await prepared.repo.lsTree("HEAD").catch(() => [] as string[])
    const byRoom = new Map<string, number>()
    for (const path of tree) {
      const room = path.split("/")[0] ?? "general"
      byRoom.set(room, (byRoom.get(room) ?? 0) + 1)
    }
    return {
      rooms: sortRooms([...byRoom.entries()].map(([name, count]) => ({ name, count }))),
      total: tree.length,
      source: "core",
    }
  }
}

export class JsonlDepthAdapter implements MemoryDepthPort {
  private readonly engine: MemoryEnginePort

  constructor(engineOrDir?: MemoryEnginePort | string, explicitAgentDir?: string) {
    if (typeof engineOrDir === "string") this.engine = new JsonlMemoryEngine(engineOrDir)
    else if (engineOrDir) this.engine = engineOrDir
    else this.engine = new JsonlMemoryEngine(explicitAgentDir)
  }

  async reflect(agentID: string): Promise<MemoryReflectResult> {
    const records = await this.engine.list(agentID)
    const seen = new Set<string>()
    const duplicateIDs: string[] = []
    for (const record of records) {
      const key = record.text.trim()
      if (!key) continue
      if (seen.has(key)) duplicateIDs.push(record.id)
      else seen.add(key)
    }
    if (duplicateIDs.length === 0) return { status: "no_changes", merged: 0, source: "local-fallback" }
    const removable = removableOf(this.engine)
    if (!removable) {
      return {
        status: "unavailable",
        merged: 0,
        source: "local-fallback",
        reason: "active memory engine does not expose remove(); cannot dedupe persistently without faking removal",
      }
    }
    let merged = 0
    for (const id of duplicateIDs) {
      if (await removable.remove(agentID, id)) merged += 1
    }
    if (merged === 0) {
      return {
        status: "unavailable",
        merged: 0,
        source: "local-fallback",
        reason: `found ${duplicateIDs.length} duplicate text(s) but none could be removed from the active engine`,
      }
    }
    return {
      status: "merged",
      merged,
      source: "local-fallback",
      reason: `local dedupe only: removed ${merged} duplicate identical text(s) from the active engine; no core reflection run`,
    }
  }

  async dream(agentID: string): Promise<MemoryDreamResult> {
    const records = await this.engine.list(agentID)
    const snippets = records
      .slice(0, 3)
      .map((r) => r.text.replace(/\s+/g, " ").trim().slice(0, 80))
    const summary =
      `synthetic-local dream summary (not a core dream run): ${records.length} memories` +
      (snippets.length > 0 ? `; first ${snippets.length}: ${snippets.join(" | ")}` : "")
    return { status: "synthetic-local", summary, source: "local-fallback" }
  }

  async palace(agentID: string): Promise<MemoryPalaceResult> {
    const records = await this.engine.list(agentID)
    const byRoom = new Map<string, number>()
    for (const record of records) {
      const room = record.tags[0]?.trim() ? record.tags[0].trim() : "general"
      byRoom.set(room, (byRoom.get(room) ?? 0) + 1)
    }
    return {
      rooms: sortRooms([...byRoom.entries()].map(([name, count]) => ({ name, count }))),
      total: records.length,
      source: "local-fallback",
    }
  }
}

/**
 * Per-operation composition: the core result wins when the core operation actually
 * succeeded; an honest core "unavailable" falls back to the local adapter over the
 * same active-engine records, with the core reason preserved in the result.
 */
export function composeMemoryDepth(core: MemoryDepthPort, local: MemoryDepthPort): MemoryDepthPort {
  return {
    async reflect(agentID) {
      const coreResult = await core.reflect(agentID)
      if (coreResult.status !== "unavailable") return coreResult
      const localResult = await local.reflect(agentID)
      return {
        ...localResult,
        reason: localResult.reason
          ? `${localResult.reason}; core reflect unavailable: ${coreResult.reason ?? "no reason given"}`
          : `core reflect unavailable (${coreResult.reason ?? "no reason given"}); local dedupe over active engine records`,
      }
    },
    async dream(agentID) {
      const coreResult = await core.dream(agentID)
      if (coreResult.status !== "unavailable") return coreResult
      const localResult = await local.dream(agentID)
      return {
        ...localResult,
        reason: `core dream unavailable (${coreResult.reason ?? "no reason given"}); synthetic-local summary over active engine records (not a core dream run)`,
      }
    },
    async palace(agentID) {
      const coreResult = await core.palace(agentID)
      if (coreResult.reason === undefined) return coreResult
      const localResult = await local.palace(agentID)
      return {
        ...localResult,
        reason: `core palace unavailable (${coreResult.reason}); local grouping over active engine records`,
      }
    },
  }
}
