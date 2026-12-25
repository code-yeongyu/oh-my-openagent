// Hermes-parity reimplementation (Nous Research Hermes Agent, MIT).
// Source behavior: `hermes-agent` tools/skill_manager_tool.py (create
// A02, patch/edit/write_file/remove_file A03, delete+absorption A04),
// tools/skill_manager_guards.py (read-before-write, curator guard,
// pinned/locked guard, symlink redirect A05), tools/skill_manager_batch.py
// + skill_lock.py + skill_ledger.py (sorted locks, atomic batch,
// append-only JSONL ledger A06), tools/skill_manager_scan.py + approval
// staging (A07), tools/skill_linter.py (description budget + advisory
// lint A08), agent/background_review.py (authoring policy A01, naming
// policy A09), file layout/placement (A10).
// W6 rows H322-H331 (A01-A10).
//
// The service registered as "hermes-skill-authoring-service" satisfies
// the W5 skill_manage shell (manage()/execute()). Writes ALWAYS stage
// for the injected `writeApprove` dep (exact name): absent or refusing
// approval never applies silently. Batches are simulated over an
// in-memory overlay first (validate + scan), then applied under sorted
// per-skill locks with temp+rename writes and whole-batch rollback.

import { createHash } from "node:crypto"
import { appendFileSync, chmodSync, closeSync, existsSync, lstatSync, mkdirSync, openSync, readFileSync, readdirSync, renameSync, rmSync, statSync, unlinkSync, writeFileSync } from "node:fs"
import { basename, dirname, join, resolve, sep } from "node:path"
import { defineFeature, type FeatureContext, type MicroFeature } from "../kernel/micro-feature.ts"
import { scanForThreats } from "./hermes-memory-layers.ts"
import {
  parseFrontmatter,
  normalizeSkillFrontmatter,
  expandSkillPath,
  SKILL_SUPPORT_DIRS,
  DEFAULT_SKILL_INDEX_DESC_LIMIT,
  type HermesSkillsIndexService,
} from "./hermes-skills-index.ts"
import {
  HermesSkillUsageStore,
  checkSkillAuthoringStandards,
  introducedSkillFindings,
  type HermesSkillFinding,
  type HermesSkillStandardInput,
} from "./hermes-skills-curator.ts"

// ---------------------------------------------------------------------------
// Authoring policy constants (A01/A09, machine-consumed by learning-loop prompts)
// ---------------------------------------------------------------------------

export const REVIEW_FORK_AUTHORING_POLICY = [
  "Preference order when updating skills from a review: 1) patch a currently-loaded skill, 2) patch an existing umbrella skill, 3) add a support file under an umbrella (references/<topic>.md, templates/, scripts/), 4) create a new class-level umbrella skill.",
  "Lesson layer: write an imperative rule plus one clause of WHY (the mechanism). No PR numbers, dates, ticket IDs, or incident narration. The same lesson learned twice is ONE rule: search the skill (and its references/) for the rule already stated before adding, and strengthen or clarify instead of appending a second copy.",
  "Do not persist: environment-dependent failures (missing binaries, fresh-install errors, unconfigured credentials), negative claims about tools ('X does not work'), transient errors that resolved, one-off task narratives, or unresolved failures dressed up as a workflow. If a tool failed because of setup state, capture the FIX, never the failure as a standing constraint.",
  "Never restate what AGENTS.md, tool schemas, or always-loaded context already teach. A skill carries workflow and pitfalls, not a codebase map or parameter list.",
  "The review fork never deletes a skill.",
].join("\n")

export const NAMING_POLICY = [
  "Name skills at class level: an umbrella for a class of task, never a PR number, error string, codename, a library name alone, or a 'fix-X-today' one-off.",
  "Extend an existing topical references/ file before creating a new one; a skill with dozens of one-off references is the failure shape, not the goal.",
  "The same lesson twice is one rule. Fix the misleading sentence in place; never append an 'UPDATE: actually...' correction underneath it.",
  "A standing preference lives in exactly one of a skill or USER.md, never both.",
  "Always-on rules live whole in SKILL.md; references/ is for depth needed only sometimes, each file topical and reusable.",
].join("\n")
export const SKILL_NAMING_POLICY = NAMING_POLICY

// ---------------------------------------------------------------------------
// Constants + types
// ---------------------------------------------------------------------------

export const SKILL_NAME_RE = /^[a-z0-9][a-z0-9._-]*$/
export const SKILL_CATEGORY_RE = /^[A-Za-z0-9][A-Za-z0-9._-]*$/
export const SKILL_CREATE_MAX_CHARS = 100_000
export const SKILL_CREATE_MAX_DESCRIPTION_CHARS = 1024
export const SKILL_SUPPORT_MAX_BYTES = 1024 * 1024
export const SKILL_SUPPORT_MAX_CHARS = 100_000
export const SKILL_LEDGER_FILENAME = ".ledger.jsonl"
export const SKILL_DEFAULT_INDEX_DESC_LIMIT = DEFAULT_SKILL_INDEX_DESC_LIMIT

export type HermesSkillManageAction = "create" | "patch" | "edit" | "write_file" | "remove_file" | "delete"
export type HermesSkillManageOrigin = "foreground" | "background" | "curator"

export interface HermesSkillManageOperation {
  action: string
  name: string
  content?: string
  category?: string
  old_string?: string
  new_string?: string
  replace_all?: boolean
  file_path?: string
  file_content?: string
  absorbed_into?: string
  sessionID?: string
  session_id?: string
}

export type HermesSkillWriteApprove = (input: {
  tool: "skill_manage"
  args: Record<string, unknown>
  operations: readonly HermesSkillManageOperation[]
  names: readonly string[]
}) => Promise<boolean> | boolean

export type HermesSkillScanDep = (content: string, path: string) => string[]

export interface HermesAuthoringIndexPort {
  findByName(nameOrLoadName: string): Promise<{ name: string; loadName: string; dir: string; path: string; description?: string } | undefined>
  viewedInSession(sessionKey: string, nameOrLoadName: string): boolean
  config?: () => { indexDescLimit?: number }
}

export interface HermesSkillsAuthoringDeps {
  home?: string
  skillsDir?: string
  createDir?: string
  externalDirs?: string[]
  otherProfileHomes?: string[]
  profiles?: { listHomes?: () => string[] }
  indexService?: HermesSkillsIndexService | HermesAuthoringIndexPort
  usageStore?: HermesSkillUsageStore
  writeApprove?: HermesSkillWriteApprove
  scan?: HermesSkillScanDep
  guardAgentCreated?: boolean
  indexDescLimit?: number
  pinnedNames?: string[]
  now?: () => number
  env?: Record<string, string | undefined>
  services?: () => Map<string, unknown>
}

export interface HermesSkillPendingEntry {
  id: string
  operations: HermesSkillManageOperation[]
  args: Record<string, unknown>
  origin: HermesSkillManageOrigin
  createdAtMs: number
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value)
}

function refusal(code: string, message: string, extra: Record<string, unknown> = {}): Record<string, unknown> {
  return { ok: false, code, error: `${code}: ${message}`, ...extra }
}

function sha256Hex(data: string): string {
  return createHash("sha256").update(data).digest("hex")
}

function originOf(args: Record<string, unknown>): HermesSkillManageOrigin {
  const raw = args["origin"]
  if (raw === "background" || raw === "curator") return raw
  if (args["background"] === true) return "background"
  return "foreground"
}

function sessionKeyOf(args: Record<string, unknown>, op?: HermesSkillManageOperation): string {
  const fromOp = op?.sessionID ?? op?.session_id
  if (fromOp !== undefined && fromOp !== "") return fromOp
  for (const key of ["sessionID", "session_id", "sessionKey"]) {
    const value = args[key]
    if (typeof value === "string" && value !== "") return value
  }
  return "default"
}

function isDirectory(path: string): boolean {
  try {
    return statSync(path).isDirectory()
  } catch {
    return false
  }
}

function safeRelPath(path: string): string | undefined {
  const rel = path.replace(/\\/g, "/")
  if (rel.startsWith("/") || rel === "" || rel.includes("\0")) return undefined
  if (rel.split("/").some((p) => p === ".." || p === "." || p === "")) return undefined
  return rel
}

// ---------------------------------------------------------------------------
// Per-skill lock manager (A06): sorted acquisition, re-entrant counts
// ---------------------------------------------------------------------------

export class SkillLockContendedError extends Error {}

export class HermesSkillLockManager {
  private readonly counts = new Map<string, number>()
  readonly acquiredOrder: string[] = []

  constructor(
    private readonly skillsDir: string,
    private readonly now: () => number = () => Date.now(),
    private readonly staleMs = 30_000,
  ) {}

  lockPathsFor(skillDirAbs: string): string[] {
    const base = basename(resolve(skillDirAbs))
    return [
      join(this.skillsDir, ".locks", `${sha256Hex(base)}.lock`),
      join(this.skillsDir, ".locks", "targets", `${sha256Hex(resolve(skillDirAbs))}.lock`),
    ]
  }

  acquire(paths: readonly string[]): () => void {
    const sorted = [...new Set(paths.map((p) => resolve(p)))].sort()
    const acquiredNow: string[] = []
    try {
      for (const lockPath of sorted) {
        const held = this.counts.get(lockPath)
        if (held !== undefined) {
          this.counts.set(lockPath, held + 1)
          continue
        }
        mkdirSync(dirname(lockPath), { recursive: true })
        let fd: number | undefined
        try {
          fd = openSync(lockPath, "wx")
        } catch (err) {
          const code = (err as { code?: string }).code
          if (code !== "EEXIST") throw err
          let stale = false
          try {
            stale = this.now() - statSync(lockPath).mtimeMs > this.staleMs
          } catch {
            stale = false
          }
          if (!stale) throw new SkillLockContendedError(`skill lock contended: ${lockPath}`)
          unlinkSync(lockPath)
          fd = openSync(lockPath, "wx")
        }
        try {
          writeFileSync(fd, JSON.stringify({ pid: process.pid, acquiredAtMs: this.now() }))
        } finally {
          closeSync(fd)
        }
        this.counts.set(lockPath, 1)
        this.acquiredOrder.push(lockPath)
        acquiredNow.push(lockPath)
      }
    } catch (err) {
      for (const lockPath of acquiredNow) this.releaseOne(lockPath)
      throw err
    }
    let released = false
    return () => {
      if (released) return
      released = true
      for (const lockPath of sorted) this.releaseOne(lockPath)
    }
  }

  private releaseOne(lockPath: string): void {
    const held = this.counts.get(lockPath)
    if (held === undefined) return
    if (held <= 1) {
      this.counts.delete(lockPath)
      try {
        unlinkSync(lockPath)
      } catch {
        // Lock file already gone; counts are the source of truth in-process.
      }
    } else {
      this.counts.set(lockPath, held - 1)
    }
  }

  heldCount(lockPath: string): number {
    return this.counts.get(resolve(lockPath)) ?? 0
  }
}

// ---------------------------------------------------------------------------
// Fuzzy patch matcher (A03): exact first, whitespace-folded fallback
// ---------------------------------------------------------------------------

interface MatchSpan {
  start: number
  end: number
  kind: "exact" | "folded"
}

function findExactSpans(content: string, needle: string): MatchSpan[] {
  const spans: MatchSpan[] = []
  if (needle === "") return spans
  let idx = content.indexOf(needle)
  while (idx !== -1) {
    spans.push({ start: idx, end: idx + needle.length, kind: "exact" })
    idx = content.indexOf(needle, idx + 1)
  }
  return spans
}

function foldWithMap(content: string): { folded: string; map: number[] } {
  let folded = ""
  const map: number[] = []
  let i = 0
  while (i < content.length) {
    const ch = content[i]!
    if (/\s/.test(ch)) {
      folded += " "
      map.push(i)
      while (i < content.length && /\s/.test(content[i]!)) i++
    } else {
      folded += ch
      map.push(i)
      i++
    }
  }
  return { folded, map }
}

function findFoldedSpans(content: string, needle: string): MatchSpan[] {
  const { folded, map } = foldWithMap(content)
  const foldedNeedle = needle.replace(/\s+/g, " ").trim()
  if (foldedNeedle === "") return []
  const spans: MatchSpan[] = []
  let idx = folded.indexOf(foldedNeedle)
  while (idx !== -1) {
    const startOrig = map[idx]!
    const lastOrig = map[idx + foldedNeedle.length - 1]!
    spans.push({ start: startOrig, end: lastOrig + 1, kind: "folded" })
    idx = folded.indexOf(foldedNeedle, idx + 1)
  }
  return spans
}

function applySpans(content: string, spans: readonly MatchSpan[], replacement: string): string {
  const sorted = [...spans].sort((a, b) => a.start - b.start)
  let out = ""
  let cursor = 0
  for (const span of sorted) {
    if (span.start < cursor) continue
    out += content.slice(cursor, span.start) + replacement
    cursor = span.end
  }
  return out + content.slice(cursor)
}

// ---------------------------------------------------------------------------
// Overlay simulation (A06 batch atomicity)
// ---------------------------------------------------------------------------

type BlobValue = { type: "file"; content: string } | { type: "package"; files: Record<string, string> } | { type: "archived"; to: string } | null

interface PlannedChange {
  action: string
  name: string
  loadName: string
  skillDir: string
  targetPath?: string
  filePath?: string
  before: BlobValue
  after: BlobValue
  corrections: string[]
  lint: HermesSkillFinding[]
}

class Overlay {
  readonly files = new Map<string, string | null>()
  readonly createdDirs = new Map<string, boolean>()

  read(path: string): string | undefined {
    const key = resolve(path)
    if (this.files.has(key)) {
      const value = this.files.get(key)
      return value === null ? undefined : value
    }
    try {
      return readFileSync(key, "utf8")
    } catch {
      return undefined
    }
  }

  exists(path: string): boolean {
    return this.read(path) !== undefined
  }

  write(path: string, content: string): void {
    this.files.set(resolve(path), content)
  }

  remove(path: string): void {
    this.files.set(resolve(path), null)
  }

  listSupportFiles(skillDir: string): string[] {
    const out = new Set<string>()
    const walk = (dir: string, rel: string): void => {
      let names: string[]
      try {
        names = readdirSync(dir).sort()
      } catch {
        return
      }
      for (const name of names) {
        const child = join(dir, name)
        const childRel = `${rel}/${name}`
        try {
          if (statSync(child).isDirectory()) walk(child, childRel)
          else out.add(childRel)
        } catch {
          continue
        }
      }
    }
    for (const sub of SKILL_SUPPORT_DIRS) {
      if (isDirectory(join(skillDir, sub))) walk(join(skillDir, sub), sub)
    }
    for (const [path, content] of this.files) {
      const resolvedDir = resolve(skillDir)
      if (path.startsWith(`${resolvedDir}${sep}`)) {
        const rel = path.slice(resolvedDir.length + 1).split(sep).join("/")
        if (content === null) out.delete(rel)
        else if (rel !== "SKILL.md") out.add(rel)
      }
    }
    return [...out].sort()
  }
}

function fileBlob(content: string | undefined): BlobValue {
  return content === undefined ? null : { type: "file", content }
}

function packageBlob(skillDir: string, overlay: Overlay): { type: "package"; files: Record<string, string> } {
  const files: Record<string, string> = {}
  const add = (rel: string, content: string): void => {
    files[rel] = content
  }
  const skillMd = overlay.read(join(skillDir, "SKILL.md"))
  if (skillMd !== undefined) add("SKILL.md", skillMd)
  for (const rel of overlay.listSupportFiles(skillDir)) {
    const content = overlay.read(join(skillDir, ...rel.split("/")))
    if (content !== undefined) add(rel, content)
  }
  return { type: "package", files }
}

function atomicWritePreserveMode(path: string, content: string): void {
  const dir = dirname(path)
  mkdirSync(dir, { recursive: true })
  let mode = 0o644
  try {
    mode = statSync(path).mode & 0o777
  } catch {
    mode = 0o644
  }
  const tmp = `${path}.tmp-${process.pid}-${Math.random().toString(36).slice(2, 8)}`
  try {
    writeFileSync(tmp, content, { mode: 0o644 })
    chmodSync(tmp, mode)
    renameSync(tmp, path)
  } catch (err) {
    try {
      unlinkSync(tmp)
    } catch {
      // Best-effort temp cleanup.
    }
    throw err
  }
}

// ---------------------------------------------------------------------------
// Service
// ---------------------------------------------------------------------------

export interface HermesSkillsAuthoringService {
  manage(args: Record<string, unknown>): Promise<unknown>
  execute(args: Record<string, unknown>): Promise<unknown>
  applySkillPending(pendingId: string, opts?: { origin?: HermesSkillManageOrigin }): Promise<unknown>
  listPending(): HermesSkillPendingEntry[]
  recordView(sessionKey: string, nameOrLoadName: string): void
  lockManager(): HermesSkillLockManager
  pendingCount(): number
}

interface ResolvedSkill {
  dir: string
  loadName: string
  rootPath: string
  name: string
}

export function createHermesSkillsAuthoringService(deps: HermesSkillsAuthoringDeps = {}): HermesSkillsAuthoringService {
  const now = deps.now ?? (() => Date.now())
  const env = deps.env ?? process.env
  const home = deps.home ?? ""
  const skillsDir = resolve(deps.skillsDir ?? join(home, "skills"))
  const createDir = resolve(deps.createDir !== undefined && deps.createDir !== "" ? expandSkillPath(deps.createDir, home, env) : skillsDir)
  const usage = deps.usageStore ?? new HermesSkillUsageStore(skillsDir, now)
  const locks = new HermesSkillLockManager(skillsDir, now)
  const viewedLocal = new Map<string, Set<string>>()
  const pending = new Map<string, HermesSkillPendingEntry>()
  let pendingCounter = 0

  const indexDescLimit = (): number => {
    if (deps.indexDescLimit !== undefined) return deps.indexDescLimit
    const cfg = deps.indexService?.config?.()
    return cfg?.indexDescLimit ?? SKILL_DEFAULT_INDEX_DESC_LIMIT
  }

  const scanDeps = (): HermesSkillScanDep => {
    if (deps.scan !== undefined) return deps.scan
    const fromServices = deps.services?.().get("hermes-skills-scan")
    if (isRecord(fromServices) && typeof fromServices["scan"] === "function") {
      return fromServices["scan"] as HermesSkillScanDep
    }
    return (content) => scanForThreats(content)
  }

  const resolveWriteApprove = (): HermesSkillWriteApprove | undefined => {
    if (deps.writeApprove !== undefined) return deps.writeApprove
    const services = deps.services?.()
    for (const key of ["writeApprove", "hermes-skills-write-approve", "hermes-memory-write-approve"]) {
      const candidate = services?.get(key)
      if (typeof candidate === "function") return candidate as HermesSkillWriteApprove
      if (isRecord(candidate) && typeof candidate["approve"] === "function") return candidate["approve"] as HermesSkillWriteApprove
    }
    return undefined
  }

  const otherHomes = (): string[] => {
    const homes = new Set<string>(deps.otherProfileHomes ?? [])
    try {
      for (const h of deps.profiles?.listHomes?.() ?? []) homes.add(h)
    } catch {
      // Profiles dep failure must not break skill resolution.
    }
    return [...homes]
  }

  const scanRoots = (): Array<{ path: string }> => {
    const roots: Array<{ path: string }> = []
    const seen = new Set<string>()
    const push = (p: string): void => {
      const r = resolve(p)
      if (!seen.has(r)) {
        seen.add(r)
        roots.push({ path: r })
      }
    }
    push(skillsDir)
    if (resolve(createDir) !== skillsDir) push(createDir)
    for (const ext of deps.externalDirs ?? []) push(expandSkillPath(ext, home, env))
    return roots
  }

  const scanRootFor = (rootPath: string, nameOrLoadName: string): ResolvedSkill | undefined => {
    if (!isDirectory(rootPath)) return undefined
    let found: ResolvedSkill | undefined
    const consider = (dir: string, loadName: string): void => {
      if (found !== undefined) return
      const skillMd = join(dir, "SKILL.md")
      let declared = basename(dir)
      try {
        const fm = parseFrontmatter(readFileSync(skillMd, "utf8")).frontmatter
        const normalized = normalizeSkillFrontmatter(fm)
        if (normalized.name !== undefined && normalized.name !== "") declared = normalized.name
      } catch {
        return
      }
      if (declared === nameOrLoadName || loadName === nameOrLoadName || basename(dir) === nameOrLoadName) {
        found = { dir: resolve(dir), loadName, rootPath: resolve(rootPath), name: declared }
      }
    }
    const walk = (dir: string, rel: string, depth: number): void => {
      if (found !== undefined) return
      let names: string[]
      try {
        names = readdirSync(dir).sort()
      } catch {
        return
      }
      if (names.includes("SKILL.md")) {
        consider(dir, rel === "" ? basename(dir) : rel)
        return
      }
      for (const name of names) {
        if (name.endsWith(".md") && name !== "SKILL.md" && name !== "DESCRIPTION.md" && name !== "README.md") {
          const loadName = rel === "" ? name.slice(0, -3) : `${rel}/${name.slice(0, -3)}`
          if (loadName === nameOrLoadName || name.slice(0, -3) === nameOrLoadName) {
            found = { dir: resolve(dir), loadName, rootPath: resolve(rootPath), name: name.slice(0, -3) }
            return
          }
        }
      }
      if (depth >= 4) return
      for (const name of names) {
        if (name.startsWith(".") || SKILL_SUPPORT_DIRS.includes(name)) continue
        const child = join(dir, name)
        try {
          if (statSync(child).isDirectory()) walk(child, rel === "" ? name : `${rel}/${name}`, depth + 1)
        } catch {
          continue
        }
      }
    }
    walk(rootPath, "", 0)
    return found
  }

  const resolveSkill = async (nameOrLoadName: string, sessionCreated: ReadonlyMap<string, ResolvedSkill>): Promise<ResolvedSkill | undefined> => {
    const created = sessionCreated.get(nameOrLoadName)
    if (created !== undefined) return created
    if (deps.indexService !== undefined) {
      try {
        const entry = await deps.indexService.findByName(nameOrLoadName)
        if (entry !== undefined) {
          return { dir: resolve(entry.dir), loadName: entry.loadName, rootPath: resolve(entry.path === entry.dir ? dirname(entry.path) : (entry as { rootPath?: string }).rootPath ?? skillsDir), name: entry.name }
        }
      } catch {
        // Fall through to the filesystem scan.
      }
    }
    for (const root of scanRoots()) {
      const found = scanRootFor(root.path, nameOrLoadName)
      if (found !== undefined) return found
    }
    return undefined
  }

  const otherProfilesHolding = (name: string): Array<{ profileHome: string; path: string }> => {
    const out: Array<{ profileHome: string; path: string }> = []
    for (const profileHome of otherHomes()) {
      const found = scanRootFor(join(profileHome, "skills"), name)
      if (found !== undefined) out.push({ profileHome, path: found.dir })
    }
    return out
  }

  const hasViewed = (sessionKey: string, resolved: ResolvedSkill): boolean => {
    const local = viewedLocal.get(sessionKey)
    if (local?.has(resolved.loadName) === true || local?.has(resolved.name) === true) return true
    if (deps.indexService?.viewedInSession(sessionKey, resolved.loadName) === true) return true
    if (deps.indexService?.viewedInSession(sessionKey, resolved.name) === true) return true
    return false
  }

  const isPinned = (resolved: ResolvedSkill): boolean =>
    usage.isPinned(resolved.loadName, resolved.name) || (deps.pinnedNames ?? []).includes(resolved.name) || (deps.pinnedNames ?? []).includes(resolved.loadName)

  const standardsFor = (skillDirAbs: string, content: string | undefined, overlay: Overlay): HermesSkillFinding[] => {
    if (content === undefined) return []
    const { frontmatter, body } = parseFrontmatter(content)
    const normalized = normalizeSkillFrontmatter(frontmatter)
    const scripts: Array<{ path: string; content: string }> = []
    const scriptsDir = join(skillDirAbs, "scripts")
    let hasScriptsDir = isDirectory(scriptsDir)
    if (isDirectory(scriptsDir)) {
      const walk = (dir: string, rel: string): void => {
        let names: string[]
        try {
          names = readdirSync(dir).sort()
        } catch {
          return
        }
        for (const name of names) {
          const child = join(dir, name)
          const childRel = `${rel}/${name}`
          try {
            if (statSync(child).isDirectory()) walk(child, childRel)
            else if (/\.(py|sh)$/.test(name)) {
              const c = overlay.read(child)
              if (c !== undefined) scripts.push({ path: childRel, content: c })
            }
          } catch {
            continue
          }
        }
      }
      walk(scriptsDir, "scripts")
    }
    if (!hasScriptsDir) {
      for (const path of overlay.files.keys()) {
        if (path.startsWith(`${resolve(skillDirAbs)}${sep}scripts${sep}`)) hasScriptsDir = true
      }
    }
    const input: HermesSkillStandardInput = {
      name: normalized.name,
      category: normalized.category,
      description: normalized.description,
      author: normalized.author,
      platforms: normalized.platforms,
      body,
      scripts,
      hasScriptsDir,
    }
    return checkSkillAuthoringStandards(input)
  }

  const validateSkillMd = (content: string): { ok: boolean; error?: string; description?: string; name?: string } => {
    if (content.length > SKILL_CREATE_MAX_CHARS) return { ok: false, error: `content is ${content.length} chars (max ${SKILL_CREATE_MAX_CHARS})` }
    const parsed = parseFrontmatter(content)
    if (!parsed.hasFrontmatter) return { ok: false, error: "content has no frontmatter block" }
    const normalized = normalizeSkillFrontmatter(parsed.frontmatter)
    if (normalized.name === undefined || normalized.name === "") return { ok: false, error: "frontmatter is missing name" }
    if (normalized.description === "") return { ok: false, error: "frontmatter is missing description" }
    if (parsed.body.trim() === "") return { ok: false, error: "skill body is empty" }
    return { ok: true, description: normalized.description, name: normalized.name }
  }

  const descriptionBudgetCheck = (input: { before?: string; after: string }): Record<string, unknown> | undefined => {
    const limit = indexDescLimit()
    if (input.before !== undefined && input.before === input.after) return undefined
    if (input.after.length > limit) {
      return { limit, actual: input.after.length }
    }
    return undefined
  }

  const validateSupportTarget = (filePath: string, allowSkillMd: boolean): { rel?: string; error?: string } => {
    const rel = safeRelPath(filePath)
    if (rel === undefined) return { error: `file_path '${filePath}' is not a safe relative path` }
    if (allowSkillMd && rel === "SKILL.md") return { rel }
    const first = rel.split("/")[0]!
    if (!SKILL_SUPPORT_DIRS.includes(first) || !rel.includes("/")) {
      return { error: `file_path '${filePath}' must live under one of ${SKILL_SUPPORT_DIRS.join("/")} (SKILL.md at the skill root is the only exception)` }
    }
    return { rel }
  }

  interface SimResult {
    overlay: Overlay
    planned: PlannedChange[]
    createdSkillDirs: Array<{ dir: string; reusedEmpty: boolean }>
    archivedMoves: Array<{ from: string; to: string }>
    removedDirs: string[]
    sessionCreated: Map<string, ResolvedSkill>
  }

  const simulate = async (input: {
    operations: HermesSkillManageOperation[]
    args: Record<string, unknown>
    origin: HermesSkillManageOrigin
  }): Promise<{ result?: Record<string, unknown>; sim?: SimResult }> => {
    const overlay = new Overlay()
    const planned: PlannedChange[] = []
    const createdSkillDirs: SimResult["createdSkillDirs"] = []
    const archivedMoves: SimResult["archivedMoves"] = []
    const removedDirs: string[] = []
    const sessionCreated = new Map<string, ResolvedSkill>()
    const limit = indexDescLimit()
    void limit

    for (let opIndex = 0; opIndex < input.operations.length; opIndex++) {
      const op = input.operations[opIndex]!
      const fail = (code: string, message: string, extra: Record<string, unknown> = {}): { result: Record<string, unknown> } => ({
        result: refusal(code, message, { opIndex, action: op.action, name: op.name, ...extra }),
      })
      const action = op.action === "edit" ? "patch" : op.action
      if (typeof op.name !== "string" || op.name === "") return fail("missing_argument", "each operation requires a name")
      const backgroundGuardNeeded = input.origin === "background"

      if (action === "create") {
        const name = op.name
        if (!SKILL_NAME_RE.test(name) || name.length > 64) {
          return fail("invalid_skill_name", `skill name '${name}' must match ^[a-z0-9][a-z0-9._-]*$ and be <= 64 chars`)
        }
        const category = op.category
        if (category !== undefined && (category.includes("/") || category.includes("\\") || !SKILL_CATEGORY_RE.test(category))) {
          return fail("invalid_skill_category", `category '${category}' must be a single directory name`)
        }
        if (typeof op.content !== "string" || op.content === "") return fail("missing_argument", "create requires non-empty content")
        if (op.content.length > SKILL_CREATE_MAX_CHARS) {
          return fail("skill_content_too_large", `create content is ${op.content.length} chars (max ${SKILL_CREATE_MAX_CHARS})`)
        }
        const validation = validateSkillMd(op.content)
        if (!validation.ok) return fail("invalid_skill_content", validation.error ?? "invalid skill content")
        if (validation.name !== name) return fail("skill_name_mismatch", `frontmatter name '${validation.name ?? ""}' does not match operation name '${name}'`)
        if ((validation.description ?? "").length > SKILL_CREATE_MAX_DESCRIPTION_CHARS) {
          return fail("description_too_long", `description is ${(validation.description ?? "").length} chars (max ${SKILL_CREATE_MAX_DESCRIPTION_CHARS})`, {
            actual: (validation.description ?? "").length,
            max: SKILL_CREATE_MAX_DESCRIPTION_CHARS,
          })
        }
        const budget = descriptionBudgetCheck({ after: validation.description ?? "" })
        if (budget !== undefined) {
          return fail("description_over_budget", `created description is ${String(budget["actual"])} chars; the index width budget is ${String(budget["limit"])} chars (skills.index_desc_limit)`, budget)
        }
        const existing = await resolveSkill(name, sessionCreated)
        if (existing !== undefined) return fail("skill_exists", `skill '${name}' already exists at ${existing.dir}; refusing to overwrite`, { path: existing.dir })
        const parentDir = category !== undefined ? join(createDir, category) : createDir
        const targetDir = join(parentDir, name)
        // Symlink-dir redirect guard (A05): never adopt a symlinked path.
        for (const candidate of [createDir, parentDir, targetDir]) {
          try {
            const st = lstatSync(candidate)
            if (st.isSymbolicLink()) return fail("symlink_redirect_refused", `create path segment '${candidate}' is a symlink; refusing to follow it`)
          } catch {
            // Missing segments are created for real below.
          }
        }
        let reusedEmpty = false
        if (existsSync(targetDir)) {
          let entries: string[]
          try {
            entries = readdirSync(targetDir)
          } catch {
            return fail("skill_exists", `skill path '${targetDir}' exists but is unreadable; refusing to adopt it`, { path: targetDir })
          }
          if (entries.length > 0) return fail("skill_exists", `skill path '${targetDir}' already exists and is not empty`, { path: targetDir })
          reusedEmpty = true
        }
        const loadName = category !== undefined ? `${category}/${name}` : name
        const targetPath = join(targetDir, "SKILL.md")
        overlay.write(targetPath, op.content)
        overlay.createdDirs.set(resolve(targetDir), reusedEmpty)
        createdSkillDirs.push({ dir: resolve(targetDir), reusedEmpty })
        const resolved: ResolvedSkill = { dir: resolve(targetDir), loadName, rootPath: resolve(createDir), name }
        sessionCreated.set(name, resolved)
        sessionCreated.set(loadName, resolved)
        planned.push({
          action: "create",
          name,
          loadName,
          skillDir: resolve(targetDir),
          targetPath,
          filePath: "SKILL.md",
          before: null,
          after: fileBlob(op.content),
          corrections: [],
          lint: standardsFor(resolve(targetDir), op.content, overlay),
        })
        continue
      }

      const resolved = await resolveSkill(op.name, sessionCreated)
      if (resolved === undefined) {
        const others = otherProfilesHolding(op.name)
        return fail("skill_not_found", `no skill named '${op.name}' in this profile's skills roots`, {
          ...(others.length > 0 ? { other_profiles: others } : {}),
          hint: others.length > 0 ? "the skill exists in another profile; load or edit it there" : undefined,
        })
      }
      const sessionKey = sessionKeyOf(input.args, op)
      const existingFileGuard = async (targetAbs: string): Promise<Record<string, unknown> | undefined> => {
        if (backgroundGuardNeeded && overlay.exists(targetAbs)) {
          if (!hasViewed(sessionKey, resolved)) {
            return fail("background_read_before_write", `background authoring must view skill '${resolved.loadName}' first (view-once-retry-once): call skill_view in this review, then retry the write`, { load_name: resolved.loadName })
          }
        }
        return undefined
      }

      if (action === "patch") {
        const support = validateSupportTarget(op.file_path ?? "SKILL.md", true)
        if (support.rel === undefined) return fail("invalid_file_path", support.error ?? "invalid file_path")
        const rel = support.rel
        const targetAbs = join(resolved.dir, ...rel.split("/"))
        const guardFail = await existingFileGuard(targetAbs)
        if (guardFail !== undefined) return guardFail
        const before = overlay.read(targetAbs)
        if (before === undefined) return fail("skill_file_not_found", `file '${rel}' does not exist in skill '${resolved.loadName}'`, { available_files: overlay.listSupportFiles(resolved.dir) })
        let after: string
        const corrections: string[] = []
        if (typeof op.content === "string") {
          after = op.content
        } else {
          if (typeof op.old_string !== "string" || op.old_string === "") return fail("missing_argument", "patch requires old_string/new_string or a full-rewrite content")
          if (typeof op.new_string !== "string") return fail("missing_argument", "patch requires new_string (use content for a full rewrite)")
          let spans = findExactSpans(before, op.old_string)
          let usedFolded = false
          if (spans.length === 0) {
            spans = findFoldedSpans(before, op.old_string)
            usedFolded = spans.length > 0
          }
          if (spans.length === 0) return fail("patch_no_match", `old_string not found in '${rel}' of skill '${resolved.loadName}'`, { file_path: rel })
          if (spans.length > 1 && op.replace_all !== true) {
            return fail("patch_ambiguous", `old_string matches ${spans.length} times in '${rel}'; pass replace_all to replace every occurrence`, { file_path: rel, matches: spans.length })
          }
          if (usedFolded) corrections.push("fuzzy whitespace-normalized match applied")
          after = applySpans(before, spans, op.new_string)
        }
        if (rel === "SKILL.md") {
          const validation = validateSkillMd(after)
          if (!validation.ok) return fail("invalid_frontmatter_after_patch", validation.error ?? "frontmatter invalid after patch")
          const beforeFm = normalizeSkillFrontmatter(parseFrontmatter(before).frontmatter)
          const budget = descriptionBudgetCheck({ before: beforeFm.description, after: validation.description ?? "" })
          if (budget !== undefined) {
            return fail("description_over_budget", `patched description is ${String(budget["actual"])} chars; the index width budget is ${String(budget["limit"])} chars`, budget)
          }
        }
        overlay.write(targetAbs, after)
        const beforeFindings = rel === "SKILL.md" ? standardsFor(resolved.dir, before, overlay) : []
        const afterFindings = rel === "SKILL.md" ? standardsFor(resolved.dir, after, overlay) : []
        planned.push({
          action: "patch",
          name: resolved.name,
          loadName: resolved.loadName,
          skillDir: resolved.dir,
          targetPath: targetAbs,
          filePath: rel,
          before: fileBlob(before),
          after: fileBlob(after),
          corrections,
          lint: introducedSkillFindings(beforeFindings, afterFindings),
        })
        continue
      }

      if (action === "write_file") {
        if (typeof op.file_path !== "string" || op.file_path === "") return fail("missing_argument", "write_file requires file_path")
        if (typeof op.file_content !== "string") return fail("missing_argument", "write_file requires file_content")
        const support = validateSupportTarget(op.file_path, true)
        if (support.rel === undefined) return fail("invalid_file_path", support.error ?? "invalid file_path")
        const rel = support.rel
        const targetAbs = join(resolved.dir, ...rel.split("/"))
        const guardFail = await existingFileGuard(targetAbs)
        if (guardFail !== undefined) return guardFail
        if (Buffer.byteLength(op.file_content, "utf8") > SKILL_SUPPORT_MAX_BYTES || op.file_content.length > SKILL_SUPPORT_MAX_CHARS) {
          return fail("support_file_too_large", `support file '${rel}' exceeds ${SKILL_SUPPORT_MAX_BYTES} bytes / ${SKILL_SUPPORT_MAX_CHARS} chars`, { file_path: rel })
        }
        const before = overlay.read(targetAbs)
        if (rel === "SKILL.md") {
          const validation = validateSkillMd(op.file_content)
          if (!validation.ok) return fail("invalid_frontmatter_after_patch", validation.error ?? "frontmatter invalid")
        }
        overlay.write(targetAbs, op.file_content)
        planned.push({
          action: "write_file",
          name: resolved.name,
          loadName: resolved.loadName,
          skillDir: resolved.dir,
          targetPath: targetAbs,
          filePath: rel,
          before: fileBlob(before),
          after: fileBlob(op.file_content),
          corrections: [],
          lint: [],
        })
        continue
      }

      if (action === "remove_file") {
        if (typeof op.file_path !== "string" || op.file_path === "") return fail("missing_argument", "remove_file requires file_path")
        const support = validateSupportTarget(op.file_path, false)
        if (support.rel === undefined) return fail("invalid_file_path", support.error ?? "invalid file_path")
        const rel = support.rel
        const targetAbs = join(resolved.dir, ...rel.split("/"))
        const guardFail = await existingFileGuard(targetAbs)
        if (guardFail !== undefined) return guardFail
        const before = overlay.read(targetAbs)
        if (before === undefined) {
          return fail("support_file_not_found", `support file '${rel}' does not exist in skill '${resolved.loadName}'`, {
            file_path: rel,
            available_files: ["SKILL.md", ...overlay.listSupportFiles(resolved.dir)],
          })
        }
        overlay.remove(targetAbs)
        planned.push({
          action: "remove_file",
          name: resolved.name,
          loadName: resolved.loadName,
          skillDir: resolved.dir,
          targetPath: targetAbs,
          filePath: rel,
          before: fileBlob(before),
          after: null,
          corrections: [],
          lint: [],
        })
        continue
      }

      if (action === "delete") {
        if (isPinned(resolved)) {
          return fail("skill_pinned_refused", `pinned skill '${resolved.loadName}' refuses delete (patch/edit/write_file/remove_file still work)`, { load_name: resolved.loadName })
        }
        const absorbed = op.absorbed_into
        if ((input.origin === "background" || input.origin === "curator") && (absorbed === undefined || absorbed === "")) {
          return fail("curator_delete_requires_absorbed_into", `background/curator delete of '${resolved.loadName}' requires absorbed_into naming the umbrella skill that absorbs it`, { load_name: resolved.loadName })
        }
        let absorbedResolved: ResolvedSkill | undefined
        if (absorbed !== undefined && absorbed !== "") {
          if (absorbed === resolved.loadName || absorbed === resolved.name) {
            return fail("invalid_absorbed_into", `absorbed_into '${absorbed}' must differ from the skill being deleted`, { load_name: resolved.loadName })
          }
          absorbedResolved = await resolveSkill(absorbed, sessionCreated)
          if (absorbedResolved === undefined || (absorbedResolved.dir === resolved.dir)) {
            return fail("invalid_absorbed_into", `absorbed_into '${absorbed}' does not resolve to an existing different skill`, { load_name: resolved.loadName })
          }
        }
        const beforePackage = packageBlob(resolved.dir, overlay)
        if (input.origin === "background" || input.origin === "curator") {
          const archiveDir = join(resolved.rootPath, ".archive")
          const to = join(archiveDir, ...resolved.loadName.split("/"))
          archivedMoves.push({ from: resolved.dir, to })
          planned.push({
            action: "delete",
            name: resolved.name,
            loadName: resolved.loadName,
            skillDir: resolved.dir,
            before: beforePackage,
            after: { type: "archived", to },
            corrections: [],
            lint: [],
          })
        } else {
          removedDirs.push(resolved.dir)
          planned.push({
            action: "delete",
            name: resolved.name,
            loadName: resolved.loadName,
            skillDir: resolved.dir,
            before: beforePackage,
            after: null,
            corrections: [],
            lint: [],
          })
        }
        continue
      }

      return fail("unknown_action", `unknown skill_manage action '${op.action}'`)
    }

    return { sim: { overlay, planned, createdSkillDirs, archivedMoves, removedDirs, sessionCreated } }
  }

  const applySim = (sim: SimResult): void => {
    const overlay = sim.overlay
    for (const change of sim.planned) {
      if (change.action === "create") {
        const existed = overlay.createdDirs.get(resolve(change.skillDir)) === true
        if (!existed) mkdirSync(change.skillDir, { recursive: true })
      }
    }
    const sortedWrites = [...overlay.files.entries()].filter(([, v]) => v !== null).sort((a, b) => (a[0] < b[0] ? -1 : 1))
    for (const [path, content] of sortedWrites) {
      atomicWritePreserveMode(path, content!)
    }
    for (const [path, content] of overlay.files.entries()) {
      if (content === null) {
        try {
          unlinkSync(path)
        } catch {
          // Already absent.
        }
      }
    }
    for (const move of sim.archivedMoves) {
      mkdirSync(dirname(move.to), { recursive: true })
      renameSync(move.from, move.to)
    }
    for (const dir of sim.removedDirs) {
      rmSync(dir, { recursive: true, force: true })
      const parent = dirname(dir)
      const root = scanRoots().map((r) => resolve(r.path)).find((r) => resolve(dir).startsWith(`${r}${sep}`))
      if (root !== undefined && resolve(parent) !== root) {
        try {
          if (readdirSync(parent).length === 0) rmSync(parent, { recursive: true, force: true })
        } catch {
          // Category dir not empty or already gone.
        }
      }
    }
  }

  const snapshotForRollback = (sim: SimResult): Map<string, { content: Buffer | null; mode: number }> => {
    const snapshot = new Map<string, { content: Buffer | null; mode: number }>()
    const paths = new Set<string>([...sim.overlay.files.keys()])
    for (const change of sim.planned) {
      if (change.targetPath !== undefined) paths.add(resolve(change.targetPath))
      paths.add(resolve(change.skillDir))
    }
    for (const dir of sim.removedDirs) paths.add(resolve(dir))
    for (const move of sim.archivedMoves) paths.add(resolve(move.from))
    for (const path of paths) {
      const existed = existsSync(path) && !isDirectory(path)
      let content: Buffer | null = null
      let mode = 0o644
      if (existed) {
        try {
          content = readFileSync(path)
          mode = statSync(path).mode & 0o777
        } catch {
          content = null
        }
      }
      snapshot.set(path, { content, mode })
    }
    return snapshot
  }

  const rollbackApply = (sim: SimResult, snapshot: Map<string, { content: Buffer | null; mode: number }>): void => {
    for (const move of sim.archivedMoves) {
      try {
        if (existsSync(move.to) && !existsSync(move.from)) renameSync(move.to, move.from)
      } catch {
        // Best-effort move undo.
      }
    }
    for (const { dir, reusedEmpty } of sim.createdSkillDirs) {
      if (!reusedEmpty) {
        try {
          rmSync(dir, { recursive: true, force: true })
        } catch {
          // Best-effort cleanup.
        }
      }
    }
    for (const [path, entry] of snapshot.entries()) {
      if (isDirectory(path)) continue
      try {
        if (entry.content === null) {
          if (existsSync(path)) unlinkSync(path)
        } else {
          mkdirSync(dirname(path), { recursive: true })
          const tmp = `${path}.tmp-rollback-${process.pid}`
          writeFileSync(tmp, entry.content, { mode: entry.mode })
          renameSync(tmp, path)
        }
      } catch {
        // Rollback is best-effort per file; originals were snapshotted bytes.
      }
    }
  }

  const appendLedger = (planned: readonly PlannedChange[]): void => {
    const ledgerPath = join(skillsDir, SKILL_LEDGER_FILENAME)
    mkdirSync(skillsDir, { recursive: true })
    const ts = new Date(now()).toISOString()
    for (const change of planned) {
      const entry = {
        ts,
        op: change.action,
        name: change.name,
        load_name: change.loadName,
        path: change.targetPath ?? change.skillDir,
        ...(change.filePath !== undefined ? { file_path: change.filePath } : {}),
        before: change.before,
        after: change.after,
      }
      appendFileSync(ledgerPath, `${JSON.stringify(entry)}\n`, "utf8")
    }
  }

  const runBatch = async (input: {
    operations: HermesSkillManageOperation[]
    args: Record<string, unknown>
    origin: HermesSkillManageOrigin
    skipApproval: boolean
  }): Promise<Record<string, unknown>> => {
    const { result: simFailure, sim } = await simulate({ operations: input.operations, args: input.args, origin: input.origin })
    if (simFailure !== undefined) return simFailure
    const names = [...new Set(sim!.planned.map((p) => p.loadName))]

    if (!input.skipApproval) {
      const approve = resolveWriteApprove()
      if (approve === undefined) {
        return refusal("hermes_skill_write_approval_missing", "skill writes always stage for approval and require the injected dep 'writeApprove'; none was provided, so nothing was applied", {
          missingDep: "writeApprove",
          names,
        })
      }
      let approved = false
      try {
        approved = (await approve({ tool: "skill_manage", args: input.args, operations: input.operations, names })) === true
      } catch {
        approved = false
      }
      if (!approved) {
        pendingCounter++
        const id = `pending-${sha256Hex(JSON.stringify(input.operations) + now() + pendingCounter).slice(0, 16)}`
        pending.set(id, { id, operations: input.operations, args: input.args, origin: input.origin, createdAtMs: now() })
        return {
          ok: false,
          staged: true,
          code: "skill_write_staged_for_approval",
          error: `skill_write_staged_for_approval: write-approval refused immediate apply; batch staged as '${id}' for replay via applySkillPending`,
          pendingId: id,
          names,
        }
      }
    }

    const scanRequired = input.origin === "background" || input.origin === "curator" || deps.guardAgentCreated === true
    if (scanRequired) {
      const scan = scanDeps()
      const findings: Array<{ path: string; pattern: string }> = []
      for (const [path, content] of sim!.overlay.files.entries()) {
        if (content === null) continue
        let patterns: string[]
        try {
          patterns = scan(content, path)
        } catch (err) {
          return refusal("skill_scan_failed", `mandatory threat scan failed for ${path}: ${err instanceof Error ? err.message : String(err)}; refusing to apply (fail-closed)`, { path })
        }
        for (const pattern of patterns) findings.push({ path, pattern })
      }
      if (findings.length > 0) {
        return refusal("skill_scan_blocked", "threat scan blocked this skill write; originals restored (nothing applied)", { findings })
      }
    }

    const lockPaths = sim!.planned.flatMap((p) => locks.lockPathsFor(p.skillDir))
    let release: (() => void) | undefined
    try {
      release = locks.acquire(lockPaths)
    } catch (err) {
      return refusal("skill_lock_contended", err instanceof Error ? err.message : String(err), { names })
    }
    const snapshot = snapshotForRollback(sim!)
    try {
      applySim(sim!)
    } catch (err) {
      rollbackApply(sim!, snapshot)
      return refusal("skill_apply_failed", `apply failed and was rolled back: ${err instanceof Error ? err.message : String(err)}`, { names })
    } finally {
      release?.()
    }
    appendLedger(sim!.planned)
    for (const change of sim!.planned) {
      if (change.action === "create") usage.recordCreate({ loadName: change.loadName, name: change.name, origin: input.origin })
      else if (change.action === "patch" || change.action === "write_file" || change.action === "remove_file") usage.recordPatch(change.loadName, change.name)
      else if (change.action === "delete" && change.after?.type === "archived") usage.setState(change.loadName, "archived")
      void basename
    }
    const allLint = sim!.planned.flatMap((p) => p.lint)
    return {
      ok: true,
      results: sim!.planned.map((p) => ({
        action: p.action,
        name: p.name,
        load_name: p.loadName,
        ...(p.filePath !== undefined ? { file_path: p.filePath } : {}),
        ...(p.targetPath !== undefined ? { path: p.targetPath } : { path: p.skillDir }),
        ...(p.corrections.length > 0 ? { corrections: p.corrections } : {}),
        ...(p.lint.length > 0 ? { lint: p.lint } : {}),
      })),
      ...(allLint.length > 0 ? { lint: allLint } : {}),
    }
  }

  const service: HermesSkillsAuthoringService = {
    async manage(args: Record<string, unknown>) {
      const rawOps = args["operations"]
      if (!Array.isArray(rawOps) || rawOps.length === 0) {
        return refusal("missing_argument", "skill_manage requires a non-empty operations batch")
      }
      const operations: HermesSkillManageOperation[] = []
      for (const raw of rawOps) {
        if (!isRecord(raw)) return refusal("missing_argument", "each skill_manage operation must be an object")
        operations.push(raw as unknown as HermesSkillManageOperation)
      }
      return runBatch({ operations, args, origin: originOf(args), skipApproval: false })
    },

    async execute(args: Record<string, unknown>) {
      return service.manage(args)
    },

    async applySkillPending(pendingId: string, opts: { origin?: HermesSkillManageOrigin } = {}) {
      const entry = pending.get(pendingId)
      if (entry === undefined) {
        return refusal("skill_pending_not_found", `no staged skill write '${pendingId}' exists`, { pendingId })
      }
      const result = await runBatch({ operations: entry.operations, args: entry.args, origin: opts.origin ?? entry.origin, skipApproval: true })
      if (result["ok"] === true) pending.delete(pendingId)
      return result
    },

    listPending() {
      return [...pending.values()].sort((a, b) => (a.id < b.id ? -1 : 1))
    },

    recordView(sessionKey: string, nameOrLoadName: string) {
      const set = viewedLocal.get(sessionKey) ?? new Set<string>()
      set.add(nameOrLoadName)
      viewedLocal.set(sessionKey, set)
    },

    lockManager() {
      return locks
    },
    pendingCount() {
      return pending.size
    },
  }
  return service
}

/** Parses the hermes-skills-authoring feature config passthrough. */
export function parseHermesSkillsAuthoringConfig(input: unknown): Record<string, unknown> {
  if (input !== null && typeof input === "object" && !Array.isArray(input)) return input as Record<string, unknown>
  return {}
}

/**
 * hermes-skills-authoring microlith (services-only, zero tools this
 * wave). Provides `hermes-skills-authoring` and registers the
 * W5-consumed service under `hermes-skill-authoring-service`.
 */
export function createHermesSkillsAuthoringFeature(deps: HermesSkillsAuthoringDeps = {}): MicroFeature<Record<string, unknown>> {
  return defineFeature<Record<string, unknown>>({
    name: "hermes-skills-authoring",
    apiVersion: 1,
    provides: ["hermes-skills-authoring"],
    configSchema: { parse: parseHermesSkillsAuthoringConfig },
    init(ctx: FeatureContext<Record<string, unknown>>) {
      const home = deps.home ?? join(ctx.paths?.dataDir ?? "", "hermes")
      const indexFromServices = (): HermesSkillsIndexService | undefined => {
        const candidate = ctx.services.get("hermes-skills-index-service")
        return candidate !== undefined ? (candidate as HermesSkillsIndexService) : undefined
      }
      const service = createHermesSkillsAuthoringService({
        ...deps,
        home,
        skillsDir: deps.skillsDir ?? join(home, "skills"),
        indexService: deps.indexService ?? indexFromServices(),
        services: deps.services ?? (() => ctx.services),
      })
      ctx.services.set("hermes-skill-authoring-service", service)
      ctx.services.set("hermes-skills-authoring", service)
      ctx.log("hermes-skills-authoring ready", {})
      return {}
    },
  })
}
