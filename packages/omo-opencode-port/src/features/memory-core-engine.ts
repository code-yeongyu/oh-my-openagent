// Real memory-core engine behind MemoryEnginePort. Lazily imports
// @oh-my-opencode/memory-core; per agent it uses a git MemFS repo at
// <agentDir>/memory/agents/<id>/repo (memory-core identity layout), writes via
// runMemoryTool under the memory-write lock (as senpi prepareMemoryEngineSession
// does), and reads committed HEAD only (lsTree/show).

import { randomUUID } from "node:crypto"
import { existsSync } from "node:fs"
import { mkdir } from "node:fs/promises"
import { join } from "node:path"
import { canonicalAgentDir } from "../kernel/paths.ts"
import type { MemoryEnginePort, MemoryRecord, MemorySearchHit } from "./memory.ts"

export class MemoryCoreUnavailableError extends Error {
  override readonly name = "MemoryCoreUnavailableError"
  constructor(message: string, options?: { cause?: unknown }) {
    super(message, options)
  }
}

interface RepoLike {
  dir: string
  init(options?: { authorName?: string }): Promise<string>
  head(): Promise<string | null>
  lsTree(revision?: string, path?: string): Promise<string[]>
  show(revision: string, path: string): Promise<string>
}
type LockFn = <T>(domain: string, operation: () => Promise<T>) => Promise<T>
interface MemoryCoreModule {
  GitMemoryRepo: new (options: { dir: string; agentId: string }) => RepoLike
  runMemoryTool: (options: { repo: RepoLike; lock: LockFn; params: Record<string, unknown> }) => Promise<unknown>
  buildIdentityPaths: (memoryRoot: string, id: string) => { repo: string; locks: string }
  createLockRecord: (purpose: string) => Promise<unknown>
  withLock: <T>(path: string, record: unknown, operation: () => Promise<T>, options?: { waitTimeoutMs?: number }) => Promise<T>
  memoryWriterLockPath: (locksDir: string) => string
  parseMemoryFile: (content: string) => { frontmatter: { description: string }; body: string }
}

let modulePromise: Promise<MemoryCoreModule> | undefined
function loadModule(): Promise<MemoryCoreModule> {
  modulePromise ??= import("@oh-my-opencode/memory-core")
    .then((mod) => mod as unknown as MemoryCoreModule)
    .catch((error: unknown) => {
      modulePromise = undefined
      throw new MemoryCoreUnavailableError(`@oh-my-opencode/memory-core unavailable: ${messageOf(error)}`, { cause: error })
    })
  return modulePromise
}
export async function isMemoryCoreAvailable(): Promise<boolean> {
  try { await loadModule(); return true } catch { return false }
}

const AUTHOR_NAME = "omo-opencode-port"
const AUTHOR_EMAIL = "port@omo.local"
const DEFAULT_LIMIT = 10
const MAX_LIMIT = 50
const META_RE = /<!-- omo-port-memory ([A-Za-z0-9_-]+) -->\s*$/

function messageOf(error: unknown): string { return error instanceof Error ? error.message : String(error) }
function sanitizeAgentID(agentID: string): string {
  const safe = agentID.replace(/[^A-Za-z0-9._-]/g, "_")
  return safe === "" || safe === "." || safe === ".." ? "default" : safe
}
function tokenize(text: string): string[] { return text.toLowerCase().match(/[\p{L}\p{N}]+/gu) ?? [] }
function descriptionFrom(text: string): string {
  const line = text.split(/\r?\n/).map((l) => l.trim()).find((l) => l.length > 0) ?? ""
  const cleaned = line.replace(/<\/?(?:description|parameter)\b[^>]*>?/gi, "").replace(/\s+/g, " ").trim().slice(0, 1024)
  return cleaned || "memory note"
}
function decodeMeta(body: string): { text: string; tags: string[]; createdAt: string; id?: string } {
  const match = META_RE.exec(body)
  if (!match) return { text: body.replace(/\s+$/, ""), tags: [], createdAt: "" }
  let meta: { id?: unknown; tags?: unknown; createdAt?: unknown } = {}
  try { meta = JSON.parse(Buffer.from(match[1] ?? "", "base64url").toString("utf8")) as typeof meta } catch { meta = {} }
  const tags = Array.isArray(meta.tags) ? meta.tags.filter((t): t is string => typeof t === "string") : []
  return {
    text: body.slice(0, match.index).replace(/\s+$/, ""),
    tags,
    createdAt: typeof meta.createdAt === "string" ? meta.createdAt : "",
    ...(typeof meta.id === "string" ? { id: meta.id } : {}),
  }
}
function stripFrontmatter(content: string): string {
  if (!content.startsWith("---\n") && !content.startsWith("---\r\n")) return content
  const close = content.indexOf("\n---", 3)
  if (close < 0) return content
  return content.slice(close + 4).replace(/^\r?\n/, "")
}
function unavailable(error: unknown, context: string): MemoryCoreUnavailableError {
  return error instanceof MemoryCoreUnavailableError ? error : new MemoryCoreUnavailableError(`${context}: ${messageOf(error)}`, { cause: error })
}

interface Prepared {
  mod: MemoryCoreModule
  repo: RepoLike
  lock: LockFn
  author: { agentId: string; authorName: string; authorEmail: string }
}
export class MemoryCoreEngine implements MemoryEnginePort {
  private readonly preparedByAgent = new Map<string, Promise<Prepared>>()
  constructor(private readonly explicitAgentDir?: string) {}
  private baseDir(): string {
    const envSet = Boolean(process.env.OMO_CODING_AGENT_DIR || process.env.SENPI_CODING_AGENT_DIR || process.env.PI_CODING_AGENT_DIR)
    return envSet || !this.explicitAgentDir ? canonicalAgentDir() : this.explicitAgentDir
  }
  private async prepared(agentID: string, createRepo: boolean): Promise<Prepared | null> {
    const safe = sanitizeAgentID(agentID)
    const cached = this.preparedByAgent.get(safe)
    if (cached) return cached
    let mod: MemoryCoreModule
    let paths: { repo: string; locks: string }
    try {
      mod = await loadModule()
      paths = mod.buildIdentityPaths(join(this.baseDir(), "memory"), safe)
    } catch (error) {
      throw unavailable(error, "memory-core unavailable")
    }
    if (!createRepo && !existsSync(join(paths.repo, ".git"))) return null
    const promise = this.buildPrepared(safe, mod, paths)
    this.preparedByAgent.set(safe, promise)
    void promise.catch(() => { if (this.preparedByAgent.get(safe) === promise) this.preparedByAgent.delete(safe) })
    return promise
  }
  private async buildPrepared(safe: string, mod: MemoryCoreModule, paths: { repo: string; locks: string }): Promise<Prepared> {
    try {
      await mkdir(paths.locks, { recursive: true })
      const repo = new mod.GitMemoryRepo({ dir: paths.repo, agentId: safe })
      const lock: LockFn = async (domain, operation) => {
        if (domain !== "memory-write") throw new Error(`unsupported lock domain '${domain}'`)
        const record = await mod.createLockRecord(`memory tool (${safe})`)
        return mod.withLock(mod.memoryWriterLockPath(paths.locks), record, operation, { waitTimeoutMs: 5_000 })
      }
      if (!existsSync(join(paths.repo, ".git"))) {
        await lock("memory-write", async () => {
          if (!existsSync(join(paths.repo, ".git"))) await repo.init({ authorName: AUTHOR_NAME })
        })
      }
      return { mod, repo, lock, author: { agentId: safe, authorName: AUTHOR_NAME, authorEmail: AUTHOR_EMAIL } }
    } catch (error) {
      throw unavailable(error, `memory-core repository unavailable for agent ${safe}`)
    }
  }
  private async readAll(agentID: string): Promise<MemoryRecord[]> {
    const prep = await this.prepared(agentID, false)
    if (!prep || !(await prep.repo.head())) return []
    const paths = (await prep.repo.lsTree("HEAD")).filter((p) => p.startsWith("notes/") && p.endsWith(".md"))
    const records: MemoryRecord[] = []
    for (const path of paths) {
      const fileID = path.slice("notes/".length, -".md".length)
      if (!fileID || fileID.includes("/")) continue
      const content = await prep.repo.show("HEAD", path)
      let body = content
      try { body = prep.mod.parseMemoryFile(content).body } catch { body = stripFrontmatter(content) }
      const decoded = decodeMeta(body)
      records.push({ id: decoded.id ?? fileID, text: decoded.text, tags: decoded.tags, createdAt: decoded.createdAt })
    }
    records.sort((a, b) => (a.createdAt < b.createdAt ? -1 : a.createdAt > b.createdAt ? 1 : 0))
    return records
  }
  async remember(agentID: string, text: string, tags: string[] = []): Promise<{ id: string }> {
    if (!text.trim()) throw new Error("text is required")
    const prep = await this.prepared(agentID, true)
    if (!prep) throw new MemoryCoreUnavailableError("memory-core repository unavailable")
    const id = randomUUID()
    const meta = Buffer.from(JSON.stringify({ id, tags: [...tags], createdAt: new Date().toISOString() }), "utf8").toString("base64url")
    await prep.mod.runMemoryTool({
      repo: prep.repo,
      lock: prep.lock,
      params: {
        command: "create",
        reason: "omo-port remember",
        author: prep.author,
        file_path: `notes/${id}.md`,
        description: descriptionFrom(text),
        file_text: `${text}\n\n<!-- omo-port-memory ${meta} -->`,
      },
    })
    return { id }
  }
  async search(agentID: string, query: string, limit: number = DEFAULT_LIMIT): Promise<MemorySearchHit[]> {
    const cap = Math.min(MAX_LIMIT, Math.max(0, Math.floor(Number.isFinite(limit) ? limit : DEFAULT_LIMIT)))
    if (cap === 0) return []
    const queryTokens = [...new Set(tokenize(query))]
    if (queryTokens.length === 0) return []
    const scored: Array<{ hit: MemorySearchHit; index: number }> = []
    ;(await this.readAll(agentID)).forEach((rec, index) => {
      const docTokens = new Set(tokenize(`${rec.text} ${rec.tags.join(" ")}`))
      const matched = queryTokens.filter((t) => docTokens.has(t)).length
      if (matched === 0) return
      scored.push({ hit: { id: rec.id, text: rec.text, score: matched / queryTokens.length, tags: [...rec.tags] }, index })
    })
    scored.sort((a, b) => b.hit.score - a.hit.score || b.index - a.index)
    return scored.slice(0, cap).map((s) => s.hit)
  }
  async list(agentID: string): Promise<MemoryRecord[]> { return this.readAll(agentID) }
  async recall(agentID: string, id: string): Promise<MemoryRecord | null> { return (await this.readAll(agentID)).find((r) => r.id === id) ?? null }
  async remove(agentID: string, id: string): Promise<boolean> {
    if (!/^[A-Za-z0-9-]+$/.test(id)) return false
    const prep = await this.prepared(agentID, false)
    if (!prep) return false
    await prep.mod.runMemoryTool({
      repo: prep.repo,
      lock: prep.lock,
      params: {
        command: "delete",
        reason: "omo-port memory reflect dedupe",
        author: prep.author,
        file_path: `notes/${id}.md`,
      },
    })
    return true
  }
}
