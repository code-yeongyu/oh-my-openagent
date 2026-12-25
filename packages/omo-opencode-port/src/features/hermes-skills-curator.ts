// Hermes-parity reimplementation (Nous Research Hermes Agent, MIT).
// Source behavior: `hermes-agent` tools/skill_usage.py (`.usage.json`
// telemetry A11/V01, sidecar state files), agent/curator.py (lifecycle
// defaults interval 7d / min-idle 2h / stale 14d / archive 30d, LLM
// consolidation opt-in default false), agent/curator_backup.py (pre-run
// tar.gz backup, rollback, byte-back restore V08), skills/AGENTS.md
// authoring standards (A12, machine-checkable subset).
// W6 rows H332 (A11), H333 (A12), H334 (V01), H341 (V08).
//
// No timers: the curator interval is the exported tick(nowMs, deps) the
// daemon calls. Writes stay under the injected skills root. The tar
// writer/reader here is a bounded real ustar implementation (deterministic
// headers, traversal-guarded extraction) for SKILL trees.

import { createHash } from "node:crypto"
import { existsSync, mkdirSync, readFileSync, readdirSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs"
import { dirname, join, relative, resolve, sep } from "node:path"
import { gzipSync, gunzipSync } from "node:zlib"
import { defineFeature, type FeatureContext, type MicroFeature } from "../kernel/micro-feature.ts"
import { atomicWriteJson, readJsonSafe } from "../kernel/dori-helpers.ts"
import type { HermesSkillEntry } from "./hermes-skills-index.ts"

// ---------------------------------------------------------------------------
// Usage telemetry (A11/V01)
// ---------------------------------------------------------------------------

export type HermesSkillUsageState = "active" | "stale" | "archived"

export interface HermesSkillUsageRecord {
  name: string
  load_name: string
  use_count: number
  view_count: number
  patch_count: number
  last_activity_at: string
  state: HermesSkillUsageState
  pinned: boolean
  created_by: string | null
  absorbed_into?: string
}

export interface HermesSkillUsageFile {
  version: 1
  skills: Record<string, HermesSkillUsageRecord>
}

const DAY_MS = 24 * 60 * 60 * 1000

function iso(ms: number): string {
  return new Date(ms).toISOString()
}

function parseIsoMs(text: string): number {
  const ms = Date.parse(text)
  return Number.isFinite(ms) ? ms : 0
}

/** `<skills>/.usage.json` store (A11). Keyed by load_name. */
export class HermesSkillUsageStore {
  private records: Record<string, HermesSkillUsageRecord> = {}
  constructor(
    readonly skillsDir: string,
    private readonly now: () => number = () => Date.now(),
  ) {
    this.load()
  }

  get usagePath(): string {
    return join(this.skillsDir, ".usage.json")
  }

  load(): void {
    const raw = readJsonSafe<HermesSkillUsageFile>(this.usagePath)
    this.records = raw !== undefined && typeof raw === "object" && raw.skills !== null && typeof raw.skills === "object" ? { ...raw.skills } : {}
  }

  save(): void {
    atomicWriteJson(this.usagePath, { version: 1, skills: this.records } satisfies HermesSkillUsageFile)
  }

  get(loadName: string): HermesSkillUsageRecord | undefined {
    return this.records[loadName] !== undefined ? { ...this.records[loadName]! } : undefined
  }

  list(): HermesSkillUsageRecord[] {
    return Object.values(this.records)
      .map((r) => ({ ...r }))
      .sort((a, b) => (a.load_name < b.load_name ? -1 : a.load_name > b.load_name ? 1 : 0))
  }

  private ensure(loadName: string, name: string): HermesSkillUsageRecord {
    const existing = this.records[loadName]
    if (existing !== undefined) return existing
    const created: HermesSkillUsageRecord = {
      name,
      load_name: loadName,
      use_count: 0,
      view_count: 0,
      patch_count: 0,
      last_activity_at: iso(this.now()),
      state: "active",
      pinned: false,
      created_by: null,
    }
    this.records[loadName] = created
    return created
  }

  recordView(loadName: string, name?: string): HermesSkillUsageRecord {
    const rec = this.ensure(loadName, name ?? loadName.split("/").pop() ?? loadName)
    rec.view_count++
    rec.last_activity_at = iso(this.now())
    if (rec.state !== "archived") rec.state = "active"
    this.save()
    return { ...rec }
  }

  recordUse(loadName: string, name?: string): HermesSkillUsageRecord {
    const rec = this.ensure(loadName, name ?? loadName.split("/").pop() ?? loadName)
    rec.use_count++
    rec.last_activity_at = iso(this.now())
    if (rec.state !== "archived") rec.state = "active"
    this.save()
    return { ...rec }
  }

  recordPatch(loadName: string, name?: string): HermesSkillUsageRecord {
    const rec = this.ensure(loadName, name ?? loadName.split("/").pop() ?? loadName)
    rec.patch_count++
    rec.last_activity_at = iso(this.now())
    if (rec.state !== "archived") rec.state = "active"
    this.save()
    return { ...rec }
  }

  /** `created_by:"agent"` is recorded ONLY from the background fork origin. */
  recordCreate(input: { loadName: string; name: string; origin?: string }): HermesSkillUsageRecord {
    const rec = this.ensure(input.loadName, input.name)
    rec.created_by = input.origin === "background" ? "agent" : "user"
    rec.last_activity_at = iso(this.now())
    rec.state = "active"
    this.save()
    return { ...rec }
  }

  setPinned(loadName: string, pinned: boolean): HermesSkillUsageRecord {
    const rec = this.ensure(loadName, loadName.split("/").pop() ?? loadName)
    rec.pinned = pinned
    this.save()
    return { ...rec }
  }

  isPinned(loadName: string, name?: string): boolean {
    const byLoad = this.records[loadName]
    if (byLoad !== undefined) return byLoad.pinned === true
    if (name !== undefined) {
      for (const rec of Object.values(this.records)) {
        if (rec.name === name && rec.pinned === true) return true
      }
    }
    return false
  }

  setState(loadName: string, state: HermesSkillUsageState, extra: { absorbedInto?: string } = {}): HermesSkillUsageRecord | undefined {
    const rec = this.records[loadName]
    if (rec === undefined) return undefined
    rec.state = state
    if (extra.absorbedInto !== undefined) rec.absorbed_into = extra.absorbedInto
    this.save()
    return { ...rec }
  }
}

// ---------------------------------------------------------------------------
// Deterministic ustar tar writer/reader (bounded) for curator backups
// ---------------------------------------------------------------------------

export interface HermesTarEntry {
  path: string
  content: Buffer
}

function tarHeader(name: string, size: number): Buffer {
  const header = Buffer.alloc(512, 0)
  const writeStr = (offset: number, len: number, value: string): void => {
    header.write(value.slice(0, len), offset, len, "utf8")
  }
  let nameField = name
  let prefix = ""
  if (name.length > 100) {
    const slash = name.lastIndexOf("/")
    if (slash <= 155 && name.length - slash - 1 <= 100) {
      prefix = name.slice(0, slash)
      nameField = name.slice(slash + 1)
    } else {
      throw new Error(`tar entry path too long for ustar: ${name}`)
    }
  }
  writeStr(0, 100, nameField)
  writeStr(100, 8, "0000644\0")
  writeStr(108, 8, "0000000\0")
  writeStr(116, 8, "0000000\0")
  writeStr(124, 12, `${size.toString(8).padStart(11, "0")}\0`)
  writeStr(136, 12, "00000000000\0")
  header.write("        ", 148, 8, "ascii")
  header.write("0", 156, 1, "ascii")
  writeStr(257, 6, "ustar\0")
  writeStr(263, 2, "00")
  if (prefix !== "") writeStr(345, 155, prefix)
  let sum = 0
  for (let i = 0; i < 512; i++) sum += header[i]!
  header.write(`${sum.toString(8).padStart(6, "0")}\0 `, 148, 8, "ascii")
  return header
}

export function createSkillsTar(entries: readonly HermesTarEntry[]): Buffer {
  const sorted = [...entries].sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0))
  const chunks: Buffer[] = []
  for (const entry of sorted) {
    chunks.push(tarHeader(entry.path, entry.content.byteLength))
    chunks.push(entry.content)
    const pad = (512 - (entry.content.byteLength % 512)) % 512
    if (pad > 0) chunks.push(Buffer.alloc(pad, 0))
  }
  chunks.push(Buffer.alloc(1024, 0))
  return Buffer.concat(chunks)
}

export function createSkillsTarGz(entries: readonly HermesTarEntry[]): Buffer {
  const gz = gzipSync(createSkillsTar(entries))
  // Deterministic bytes: zero the gzip MTIME header field (bytes 4..8).
  gz.writeUInt32LE(0, 4)
  return gz
}

export function parseSkillsTar(buffer: Buffer): HermesTarEntry[] {
  const out: HermesTarEntry[] = []
  let offset = 0
  while (offset + 512 <= buffer.length) {
    const header = buffer.subarray(offset, offset + 512)
    if (header.every((b) => b === 0)) break
    const readStr = (start: number, len: number): string => {
      const raw = header.subarray(start, start + len)
      const nul = raw.indexOf(0)
      return (nul === -1 ? raw : raw.subarray(0, nul)).toString("utf8")
    }
    const prefix = readStr(345, 155)
    const name = readStr(0, 100)
    const fullName = prefix !== "" ? `${prefix}/${name}` : name
    const sizeText = readStr(124, 12).trim()
    const size = sizeText === "" ? 0 : parseInt(sizeText, 8)
    if (!Number.isFinite(size) || size < 0) throw new Error(`invalid tar size for entry ${fullName}`)
    const type = header[156] === 0 ? "0" : String.fromCharCode(header[156]!)
    const contentStart = offset + 512
    if (type === "0") {
      out.push({ path: fullName, content: Buffer.from(buffer.subarray(contentStart, contentStart + size)) })
    }
    offset = contentStart + Math.ceil(size / 512) * 512
  }
  return out
}

function collectSkillTreeFiles(root: string): HermesTarEntry[] {
  const out: HermesTarEntry[] = []
  const skipped = new Set([".archive", ".locks", ".curator_state", ".curator_backups", ".usage.json", ".bundled_manifest", ".curator_suppressed", ".ledger.jsonl"])
  const walk = (dir: string, rel: string): void => {
    let names: string[]
    try {
      names = readdirSync(dir).sort()
    } catch {
      return
    }
    for (const name of names) {
      if (rel === "" && skipped.has(name)) continue
      if (name === ".git" || name === "node_modules") continue
      const child = join(dir, name)
      const childRel = rel === "" ? name : `${rel}/${name}`
      let st
      try {
        st = statSync(child)
      } catch {
        continue
      }
      if (st.isDirectory()) walk(child, childRel)
      else if (st.isFile()) out.push({ path: childRel, content: readFileSync(child) })
    }
  }
  if (existsSync(root)) walk(root, "")
  return out.sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0))
}

export function curatorBackupsDir(skillsDir: string): string {
  return join(skillsDir, ".curator_backups")
}

/** Pre-run tar.gz backup of the whole skills tree (deterministic bytes). */
export function backupSkillsTree(skillsDir: string, opts: { nowMs?: number; backupDir?: string } = {}): { backupPath: string; fileCount: number; bytes: number } {
  const nowMs = opts.nowMs ?? Date.now()
  const dir = opts.backupDir ?? curatorBackupsDir(skillsDir)
  mkdirSync(dir, { recursive: true })
  const entries = collectSkillTreeFiles(skillsDir)
  const gz = createSkillsTarGz(entries)
  const stamp = new Date(nowMs).toISOString().replace(/[:.]/g, "-")
  const backupPath = join(dir, `backup-${stamp}.tar.gz`)
  const tmp = `${backupPath}.tmp-${process.pid}`
  writeFileSync(tmp, gz)
  renameSync(tmp, backupPath)
  return { backupPath, fileCount: entries.length, bytes: gz.byteLength }
}

function listBackups(backupDir: string): string[] {
  try {
    return readdirSync(backupDir)
      .filter((n) => n.endsWith(".tar.gz"))
      .sort()
      .map((n) => join(backupDir, n))
  } catch {
    return []
  }
}

/** Roll back from the newest backup (traversal-guarded extraction). */
export function rollbackLastSkillsBackup(skillsDir: string, opts: { backupDir?: string; backupPath?: string } = {}): { ok: boolean; code?: string; error?: string; restoredFrom?: string; files?: string[] } {
  const dir = opts.backupDir ?? curatorBackupsDir(skillsDir)
  const backupPath = opts.backupPath ?? listBackups(dir).pop()
  if (backupPath === undefined) return { ok: false, code: "curator_backup_missing", error: "curator_backup_missing: no curator backup exists to roll back to" }
  let entries: HermesTarEntry[]
  try {
    entries = parseSkillsTar(gunzipSync(readFileSync(backupPath)))
  } catch (err) {
    return { ok: false, code: "curator_backup_corrupt", error: `curator_backup_corrupt: ${err instanceof Error ? err.message : String(err)}` }
  }
  const rootResolved = resolve(skillsDir)
  const restored: string[] = []
  for (const entry of entries) {
    const rel = entry.path.replace(/\\/g, "/")
    if (rel.startsWith("/") || rel.split("/").includes("..")) {
      return { ok: false, code: "curator_backup_traversal_refused", error: `curator_backup_traversal_refused: entry '${entry.path}' escapes the skills dir` }
    }
    const target = join(skillsDir, ...rel.split("/"))
    if (!resolve(target).startsWith(`${rootResolved}${sep}`)) {
      return { ok: false, code: "curator_backup_traversal_refused", error: `curator_backup_traversal_refused: entry '${entry.path}' escapes the skills dir` }
    }
    mkdirSync(dirname(target), { recursive: true })
    writeFileSync(target, entry.content)
    restored.push(rel)
  }
  return { ok: true, restoredFrom: backupPath, files: restored.sort() }
}

/** Restore one archived skill byte-back from `.archive/<load_name>`. */
export function restoreArchivedSkill(skillsDir: string, loadName: string): { ok: boolean; code?: string; error?: string; from?: string; to?: string } {
  const relParts = loadName.split("/").filter((p) => p !== "" && p !== "." && p !== "..")
  if (relParts.length === 0 || relParts.join("/") !== loadName) {
    return { ok: false, code: "invalid_load_name", error: `invalid_load_name: '${loadName}' is not a safe relative skill path` }
  }
  const from = join(skillsDir, ".archive", ...relParts)
  const to = join(skillsDir, ...relParts)
  if (!existsSync(from)) return { ok: false, code: "archive_not_found", error: `archive_not_found: no archived copy of '${loadName}' under .archive/` }
  if (existsSync(to)) return { ok: false, code: "restore_target_exists", error: `restore_target_exists: '${loadName}' already exists in the skills dir; refusing to overwrite` }
  mkdirSync(dirname(to), { recursive: true })
  renameSync(from, to)
  return { ok: true, from, to }
}

// ---------------------------------------------------------------------------
// Authoring standards gate (A12, machine-checkable subset)
// ---------------------------------------------------------------------------

export const SKILL_MARKETING_WORDS: readonly string[] = ["powerful", "comprehensive", "seamless", "advanced"]

export interface HermesSkillStandardInput {
  name?: string
  category?: string
  description?: string
  author?: string
  platforms?: readonly string[]
  body?: string
  scripts?: ReadonlyArray<{ path: string; content: string }>
  hasScriptsDir?: boolean
}

export interface HermesSkillFinding {
  rule: string
  message: string
  severity: "error" | "warning"
}

const POSIX_ONLY_PATTERNS: ReadonlyArray<{ id: string; pattern: RegExp; implies: string }> = [
  { id: "fcntl", pattern: /\bfcntl\b/, implies: "posix" },
  { id: "termios", pattern: /\btermios\b/, implies: "posix" },
  { id: "setsid", pattern: /\bos\.setsid\b/, implies: "posix" },
  { id: "hardcoded_tmp", pattern: /["'`]\/tmp\//, implies: "posix" },
  { id: "proc_fs", pattern: /\/proc\//, implies: "posix" },
  { id: "sigkill", pattern: /\bSIGKILL\b/, implies: "posix" },
  { id: "kill_zero_probe", pattern: /os\.kill\([^)]*,\s*0\)/, implies: "posix" },
  { id: "osascript", pattern: /\bosascript\b/, implies: "macos" },
  { id: "apt", pattern: /\bapt(?:-get)?\b/, implies: "linux" },
  { id: "systemctl", pattern: /\bsystemctl\b/, implies: "linux" },
  { id: "bash_heredoc", pattern: /<<-?\s*['"]?[A-Za-z_]+/, implies: "posix" },
]

/**
 * Machine-checkable subset of skills/AGENTS.md authoring standards
 * (A12): description length/sentence/marketing/name-repeat, human-first
 * author credit, platforms audited against script imports, helper
 * scripts shipped (inline-code-block heuristic: >40 fenced lines with
 * no shipped scripts), modern-section presence. Prose-order and style
 * rules with no machine seam are intentionally not asserted here.
 */
export function checkSkillAuthoringStandards(skill: HermesSkillStandardInput): HermesSkillFinding[] {
  const findings: HermesSkillFinding[] = []
  const description = (skill.description ?? "").trim()
  if (description.length > 60) {
    findings.push({ rule: "description_length", message: `description is ${description.length} chars (standard: <= 60)`, severity: "error" })
  }
  if (description !== "" && !description.endsWith(".")) {
    findings.push({ rule: "description_sentence", message: "description must be one sentence ending with a period", severity: "error" })
  }
  if (description !== "") {
    const terminals = description.match(/[.!?]+(?=\s|$)/g) ?? []
    if (terminals.length > 1) {
      findings.push({ rule: "description_sentence", message: `description has ${terminals.length} sentences (standard: one)`, severity: "error" })
    }
    const lower = description.toLowerCase()
    for (const word of SKILL_MARKETING_WORDS) {
      if (new RegExp(`\\b${word}\\b`).test(lower)) {
        findings.push({ rule: "description_marketing", message: `description uses marketing word '${word}'`, severity: "error" })
      }
    }
    const nameWords = (skill.name ?? "").toLowerCase().replace(/[-_]+/g, " ").split(/\s+/).filter((w) => w.length > 2)
    for (const word of nameWords) {
      if (new RegExp(`\\b${word}\\b`).test(lower)) {
        findings.push({ rule: "description_name_repeat", message: `description repeats the skill name word '${word}'`, severity: "warning" })
      }
    }
    if (skill.category !== undefined && skill.category !== "" && new RegExp(`\\b${skill.category.toLowerCase().replace(/[-_]+/g, " ")}\\b`).test(lower)) {
      findings.push({ rule: "description_category_repeat", message: `description repeats the category name '${skill.category}'`, severity: "warning" })
    }
  }
  if (skill.author === undefined || skill.author.trim() === "") {
    findings.push({ rule: "author_missing", message: "author is missing (human credit first, Hermes Agent second)", severity: "warning" })
  } else if (skill.author.trim().toLowerCase() === "hermes agent") {
    findings.push({ rule: "author_human_first", message: "author credits only the tool; name the human author first", severity: "warning" })
  }
  const scripts = skill.scripts ?? []
  const platforms = (skill.platforms ?? []).map((p) => p.toLowerCase())
  for (const script of scripts) {
    if (!/\.(py|sh)$/.test(script.path)) continue
    for (const { id, pattern, implies } of POSIX_ONLY_PATTERNS) {
      if (!pattern.test(script.content)) continue
      if (platforms.length === 0) {
        findings.push({ rule: "platforms_missing", message: `script ${script.path} uses POSIX-only primitive '${id}' but platforms is undeclared`, severity: "error" })
      } else if (implies === "posix" && platforms.includes("windows")) {
        findings.push({ rule: "platforms_vs_scripts", message: `script ${script.path} uses POSIX-only primitive '${id}' but platforms includes windows`, severity: "warning" })
      } else if (implies !== "posix" && !platforms.includes(implies)) {
        findings.push({ rule: "platforms_vs_scripts", message: `script ${script.path} uses '${id}' (${implies}-bound) but platforms is [${platforms.join(", ")}]`, severity: "warning" })
      }
    }
  }
  const body = skill.body ?? ""
  if (body.trim() !== "") {
    const fenceLines = body.split("\n").filter((l) => l.trim().startsWith("```")).length
    const bodyLines = body.split("\n").length
    if (fenceLines >= 2 && bodyLines > 40 && !skill.hasScriptsDir && scripts.length === 0) {
      findings.push({ rule: "inline_code_heuristic", message: "body carries large inline code blocks with no shipped scripts/ helper (heuristic)", severity: "warning" })
    }
    if (/^##\s+/m.test(body) && !/^##\s+When to Use\s*$/m.test(body)) {
      findings.push({ rule: "section_order", message: "body has ## sections but no '## When to Use' (modern section order)", severity: "warning" })
    }
  }
  return findings
}

/** Findings present in `after` but not in `before` (A08 advisory attachment). */
export function introducedSkillFindings(before: readonly HermesSkillFinding[], after: readonly HermesSkillFinding[]): HermesSkillFinding[] {
  const beforeKeys = new Set(before.map((f) => `${f.rule}:${f.message}`))
  return after.filter((f) => !beforeKeys.has(`${f.rule}:${f.message}`))
}

export function standardsInputFromEntry(entry: HermesSkillEntry, extra: Partial<HermesSkillStandardInput> = {}): HermesSkillStandardInput {
  const body = typeof entry.frontmatter["__body"] === "string" ? (entry.frontmatter["__body"] as string) : ""
  return {
    name: entry.name,
    category: entry.category,
    description: entry.description,
    author: entry.author,
    platforms: entry.platforms,
    body,
    ...extra,
  }
}

// ---------------------------------------------------------------------------
// Curator lifecycle tick (A11/V08)
// ---------------------------------------------------------------------------

export const CURATOR_DEFAULTS = {
  intervalDays: 7,
  minIdleHours: 2,
  staleAfterDays: 14,
  archiveAfterDays: 30,
  consolidate: false,
} as const

export interface HermesCuratorConfig {
  intervalDays: number
  minIdleHours: number
  staleAfterDays: number
  archiveAfterDays: number
  consolidate: boolean
}

export function normalizeCuratorConfig(input: unknown): HermesCuratorConfig {
  const raw = ((): Record<string, unknown> => {
    if (input !== null && typeof input === "object" && !Array.isArray(input)) {
      const rec = input as Record<string, unknown>
      if (rec["curator"] !== null && typeof rec["curator"] === "object" && !Array.isArray(rec["curator"])) return rec["curator"] as Record<string, unknown>
      return rec
    }
    return {}
  })()
  const num = (key: string, fallback: number): number => {
    const v = raw[key]
    return typeof v === "number" && Number.isFinite(v) && v >= 0 ? v : fallback
  }
  return {
    intervalDays: num("interval_days", num("intervalDays", CURATOR_DEFAULTS.intervalDays)),
    minIdleHours: num("min_idle_hours", num("minIdleHours", CURATOR_DEFAULTS.minIdleHours)),
    staleAfterDays: num("stale_after_days", num("staleAfterDays", CURATOR_DEFAULTS.staleAfterDays)),
    archiveAfterDays: num("archive_after_days", num("archiveAfterDays", CURATOR_DEFAULTS.archiveAfterDays)),
    consolidate: raw["consolidate"] === true || raw["llm_consolidation"] === true,
  }
}

export interface HermesCuratorState {
  last_run_at_ms?: number
  last_backup_path?: string
}

export function loadCuratorState(skillsDir: string): HermesCuratorState {
  return readJsonSafe<HermesCuratorState>(join(skillsDir, ".curator_state")) ?? {}
}

export function saveCuratorState(skillsDir: string, state: HermesCuratorState): void {
  atomicWriteJson(join(skillsDir, ".curator_state"), state)
}

export interface HermesCuratorConsolidation {
  from: string
  absorbed_into: string
}

export interface HermesCuratorTickResult {
  ran: boolean
  code?: string
  error?: string
  missingDep?: string
  reason?: string
  backupPath?: string
  staleMarked: string[]
  archived: string[]
  consolidated: string[]
  skippedPinnedOrForeign: string[]
  nowMs: number
}

/**
 * Curator tick (A11). The daemon owns scheduling; this exported fn is
 * the whole lifecycle unit. Gates: min-idle since last activity, then
 * interval since last run. Touches only `created_by:"agent"` records,
 * never deletes (archive is the max), pinned skills are exempt.
 * Consolidation is opt-in (default false); enabling it without the
 * injected `consolidate` dep refuses by exact dep name.
 */
export async function runHermesCuratorTick(input: {
  skillsDir: string
  nowMs: number
  lastActivityMs?: number
  config?: unknown
  consolidate?: (candidates: HermesCuratorConsolidation[]) => Promise<HermesCuratorConsolidation[]> | HermesCuratorConsolidation[]
  usageStore?: HermesSkillUsageStore
  backupDir?: string
  dryRun?: boolean
}): Promise<HermesCuratorTickResult> {
  const config = normalizeCuratorConfig(input.config ?? {})
  const nowMs = input.nowMs
  const base: HermesCuratorTickResult = { ran: false, staleMarked: [], archived: [], consolidated: [], skippedPinnedOrForeign: [], nowMs }
  if (config.consolidate && input.consolidate === undefined) {
    return {
      ...base,
      code: "curator_consolidate_dep_missing",
      error: "curator_consolidate_dep_missing: curator consolidation is enabled but the injected dep 'consolidate' is absent; refusing instead of faking an LLM pass",
      missingDep: "consolidate",
    }
  }
  const lastActivityMs = input.lastActivityMs ?? nowMs
  const idleMs = nowMs - lastActivityMs
  if (idleMs < config.minIdleHours * 60 * 60 * 1000) {
    return { ...base, reason: "not_idle" }
  }
  const state = loadCuratorState(input.skillsDir)
  if (state.last_run_at_ms !== undefined && nowMs - state.last_run_at_ms < config.intervalDays * DAY_MS) {
    return { ...base, reason: "interval_not_due" }
  }
  const store = input.usageStore ?? new HermesSkillUsageStore(input.skillsDir, () => nowMs)
  let backupPath: string | undefined
  if (input.dryRun !== true) {
    backupPath = backupSkillsTree(input.skillsDir, { nowMs, backupDir: input.backupDir }).backupPath
  }
  const staleMarked: string[] = []
  const archived: string[] = []
  const skipped: string[] = []
  const staleAfterMs = config.staleAfterDays * DAY_MS
  const archiveAfterMs = config.archiveAfterDays * DAY_MS
  for (const rec of store.list()) {
    if (rec.created_by !== "agent") {
      skipped.push(rec.load_name)
      continue
    }
    if (rec.pinned) {
      skipped.push(rec.load_name)
      continue
    }
    const idleFor = nowMs - parseIsoMs(rec.last_activity_at)
    if (idleFor >= archiveAfterMs) {
      if (input.dryRun !== true) archiveSkillDir(input.skillsDir, rec.load_name)
      store.setState(rec.load_name, "archived")
      archived.push(rec.load_name)
    } else if (idleFor >= staleAfterMs && rec.state === "active") {
      if (input.dryRun !== true) store.setState(rec.load_name, "stale")
      staleMarked.push(rec.load_name)
    }
  }
  const consolidated: string[] = []
  if (config.consolidate && input.consolidate !== undefined) {
    const candidates = store
      .list()
      .filter((r) => r.created_by === "agent" && !r.pinned)
      .map((r) => ({ from: r.load_name, absorbed_into: "" }))
    const merges = await input.consolidate(candidates)
    for (const merge of merges) {
      if (merge.from === merge.absorbed_into || merge.absorbed_into === "") continue
      const target = store.get(merge.absorbed_into)
      if (target === undefined) continue
      if (input.dryRun !== true) {
        archiveSkillDir(input.skillsDir, merge.from)
        store.setState(merge.from, "archived", { absorbedInto: merge.absorbed_into })
      }
      consolidated.push(merge.from)
    }
  }
  if (input.dryRun !== true) {
    saveCuratorState(input.skillsDir, { last_run_at_ms: nowMs, ...(backupPath !== undefined ? { last_backup_path: backupPath } : {}) })
  }
  return { ran: true, ...(backupPath !== undefined ? { backupPath } : {}), staleMarked, archived, consolidated, skippedPinnedOrForeign: skipped, nowMs }
}

function archiveSkillDir(skillsDir: string, loadName: string): boolean {
  const parts = loadName.split("/").filter((p) => p !== "" && p !== ".." && p !== ".")
  if (parts.length === 0) return false
  const from = join(skillsDir, ...parts)
  const to = join(skillsDir, ".archive", ...parts)
  if (!existsSync(from)) return false
  if (existsSync(to)) return false
  mkdirSync(dirname(to), { recursive: true })
  renameSync(from, to)
  pruneEmptyParents(skillsDir, dirname(from))
  return true
}

function pruneEmptyParents(skillsRoot: string, dir: string): void {
  const root = resolve(skillsRoot)
  let current = resolve(dir)
  while (current !== root && current.startsWith(`${root}${sep}`)) {
    try {
      if (readdirSync(current).length > 0) break
      rmSync(current, { recursive: true, force: true })
    } catch {
      break
    }
    current = dirname(current)
  }
}

export function parseHermesSkillsCuratorConfig(input: unknown): Record<string, unknown> {
  if (input !== null && typeof input === "object" && !Array.isArray(input)) return input as Record<string, unknown>
  return {}
}

export interface HermesSkillsCuratorDeps {
  skillsDir?: string
  home?: string
  now?: () => number
  config?: unknown
  consolidate?: (candidates: HermesCuratorConsolidation[]) => Promise<HermesCuratorConsolidation[]> | HermesCuratorConsolidation[]
  usageStore?: HermesSkillUsageStore
}

/**
 * hermes-skills-curator microlith (services-only). Provides
 * `hermes-skills-curator` with the usage store, tick, backup/restore,
 * and the A12 standards gate. The daemon wires tick scheduling.
 */
export function createHermesSkillsCuratorFeature(deps: HermesSkillsCuratorDeps = {}): MicroFeature<Record<string, unknown>> {
  return defineFeature<Record<string, unknown>>({
    name: "hermes-skills-curator",
    apiVersion: 1,
    provides: ["hermes-skills-curator"],
    configSchema: { parse: parseHermesSkillsCuratorConfig },
    init(ctx: FeatureContext<Record<string, unknown>>) {
      const skillsDirOf = (): string => deps.skillsDir ?? join(deps.home ?? join(ctx.paths?.dataDir ?? "", "hermes"), "skills")
      const clock = deps.now ?? (() => Date.now())
      const service = {
        skillsDir: skillsDirOf,
        usageStore: () => deps.usageStore ?? new HermesSkillUsageStore(skillsDirOf(), clock),
        tick: (input: { nowMs?: number; lastActivityMs?: number; dryRun?: boolean; consolidate?: HermesSkillsCuratorDeps["consolidate"] } = {}) =>
          runHermesCuratorTick({
            skillsDir: skillsDirOf(),
            nowMs: input.nowMs ?? clock(),
            config: deps.config ?? ctx.config,
            consolidate: input.consolidate ?? deps.consolidate,
            usageStore: deps.usageStore,
            ...(input.lastActivityMs !== undefined ? { lastActivityMs: input.lastActivityMs } : {}),
            ...(input.dryRun === true ? { dryRun: true } : {}),
          }),
        backup: (opts: { nowMs?: number } = {}) => backupSkillsTree(skillsDirOf(), { nowMs: opts.nowMs ?? clock() }),
        rollbackLastBackup: () => rollbackLastSkillsBackup(skillsDirOf()),
        restoreFromArchive: (loadName: string) => restoreArchivedSkill(skillsDirOf(), loadName),
        checkStandards: checkSkillAuthoringStandards,
        defaults: CURATOR_DEFAULTS,
        config: () => normalizeCuratorConfig(deps.config ?? ctx.config),
      }
      ctx.services.set("hermes-skills-curator", service)
      ctx.services.set("hermes-curator-service", service)
      ctx.log("hermes-skills-curator ready", {})
      return {}
    },
  })
}
