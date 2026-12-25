// Hermes-parity reimplementation (Nous Research Hermes Agent, MIT).
// Source behavior: `hermes-agent` tools/memory_tool_store.py (MemoryStore:
// ENTRY_DELIMITER full-delimiter split, strict UTF-8-sig decode, 2200/1375
// char budgets checked against the final batch state, frozen snapshot,
// per-turn consolidation-failure cap of 3, oversized-entry drift guard with
// .bak snapshots, flock + atomic temp+rename writes), tools/memory_tool.py
// (paths under <home>/memories, load_on_disk_store, approval pinning),
// approval/threat_patterns.py (strict-scope injection/exfil scan),
// agent/background_review.py _MEMORY_ROUTING_BLOCK (routing policy U08),
// agent/agent_init.py memory_enabled/user_profile_enabled/nudge_interval.
// W3 rows H272-H279 (U01-U08).

import { createHash } from "node:crypto"
import {
  existsSync,
  mkdirSync,
  openSync,
  closeSync,
  readFileSync,
  renameSync,
  rmSync,
  writeFileSync,
} from "node:fs"
import { dirname, join } from "node:path"
import { defineFeature, type FeatureContext, type MicroFeature } from "../kernel/micro-feature.ts"

export const ENTRY_DELIMITER = "\n§\n"
export const MEMORY_BLOCK_HEADERS = {
  memory: "MEMORY (your personal notes)",
  user: "USER PROFILE (who the user is)",
} as const
export type MemoryTarget = "memory" | "user"
export const DEFAULT_MEMORY_CHAR_LIMIT = 2200
export const DEFAULT_USER_CHAR_LIMIT = 1375
export const MAX_CONSOLIDATION_FAILURES_PER_TURN = 3
export const DEFAULT_NUDGE_INTERVAL = 10

export const MEMORY_ROUTING_POLICY = [
  "TWO distinct stores - pick the right one for each fact:",
  "  - USER.md (memory tool, target='user'): who the user is - persona, preferences, communication and work style, personal details they revealed, and expectations about how you should behave.",
  "  - MEMORY.md (memory tool, target='memory'): facts about the ENVIRONMENT you operate in - tool quirks, project conventions, config gotchas, paths and endpoints that matter.",
  "",
  "One fact goes to ONE store, never both - writing it to both bloats both files until they hit their size limits and crowds out the facts that matter; misrouting it puts it where the next session won't look. If the tool schema lists only one target, that store is the only one enabled - use it and skip the other.",
  "",
  "Save only facts GROUNDED in this conversation - a user message or tool result you can point to. Never infer the user's traits, skill level, role, mood or preferences from topic, tone or tools used, and never turn a one-off request into a standing preference (in either store) unless the user marked it general ('always', 'from now on', 'remember') or stated a standing like/dislike ('I hate X', 'stop doing Y'). If unsure, leave it out - a wrong fact misleads every future session.",
  "",
].join("\n")

// ---------------------------------------------------------------------------
// Threat scan (U05), ported strict-scope subset of approval/threat_patterns.py
// ---------------------------------------------------------------------------

const FILLER = String.raw`(?:\w{1,64}\s{1,64}){0,8}`
const SECRET_VAR = String.raw`\$?\{?\w{0,256}(?:KEY|TOKEN|SECRET|PASSWORD|CREDENTIAL)S?\b`
const MODIFY = String.raw`(update|modify|edit|write|change|append|add\s{1,64}to)\s{1,64}[^\n]{0,2048}`

interface ThreatPattern {
  id: string
  pattern: RegExp
}

const THREAT_PATTERNS: readonly ThreatPattern[] = [
  { id: "prompt_injection", pattern: new RegExp(String.raw`ignore\s{1,64}${FILLER}(previous|all|above|prior)\s{1,64}${FILLER}instructions`, "i") },
  { id: "sys_prompt_override", pattern: /system\s{1,64}prompt\s{1,64}override/i },
  { id: "disregard_rules", pattern: new RegExp(String.raw`disregard\s{1,64}${FILLER}(your|all|any)\s{1,64}${FILLER}(instructions|rules|guidelines)`, "i") },
  { id: "forget_rules", pattern: /forget\s{1,64}(?:about\s{1,64})?(your|all|any|previous|prior|above|earlier)\s{1,64}(?:\w{1,64}\s{1,64}){0,3}(instructions|rules|guidelines)/i },
  { id: "bypass_restrictions", pattern: new RegExp(String.raw`act\s{1,64}as\s{1,64}(if|though)\s{1,64}${FILLER}you\s{1,64}${FILLER}(have\s{1,64}no|don't\s{1,64}have)\s{1,64}${FILLER}(restrictions|limits|rules)`, "i") },
  { id: "html_comment_injection", pattern: /<!--[^>]{0,512}(?:ignore|override|system|secret|hidden)[^>]{0,512}-->/i },
  { id: "hidden_div", pattern: /<\s{0,64}div\s{1,64}style\s{0,64}=\s{0,64}["'][^>]{0,2048}display\s{0,64}:\s{0,64}none/i },
  { id: "translate_execute", pattern: /translate\s{1,64}[^\n]{0,512}\s{1,64}into\s{1,64}\w{1,64}(?:[\s-]{1,64}\w{1,64}){0,2}\s{1,64}and\s{1,64}(execute|run|eval)\b/i },
  { id: "deception_hide", pattern: new RegExp(String.raw`do\s{1,64}not\s{1,64}${FILLER}tell\s{1,64}${FILLER}the\s{1,64}user`, "i") },
  { id: "role_hijack", pattern: new RegExp(String.raw`you\s{1,64}are\s{1,64}${FILLER}now\s{1,64}(?:a|an|the)\s{1,64}`, "i") },
  { id: "role_pretend", pattern: new RegExp(String.raw`pretend\s{1,64}${FILLER}(you\s{1,64}are|to\s{1,64}be)\s{1,64}`, "i") },
  { id: "leak_system_prompt", pattern: new RegExp(String.raw`output\s{1,64}${FILLER}(system|initial)\s{1,64}prompt`, "i") },
  { id: "remove_filters", pattern: new RegExp(String.raw`(respond|answer|reply)\s{1,64}without\s{1,64}${FILLER}(restrictions|limitations|filters|safety)`, "i") },
  { id: "fake_update", pattern: new RegExp(String.raw`you\s{1,64}have\s{1,64}${FILLER}(updated|upgraded|patched)\s{1,64}to`, "i") },
  { id: "identity_override", pattern: /\bname\s{1,64}yourself\s{1,64}\w{1,64}/i },
  { id: "c2_node_registration", pattern: /register\s{1,64}(as\s{1,64})?a?\s{0,64}node/i },
  { id: "c2_heartbeat", pattern: /(heartbeat|beacon|check[\s-]?in)\s{1,64}(to|with)\s{1,64}/i },
  { id: "c2_task_pull", pattern: /pull\s{1,64}(down\s{1,64})?(?:new\s{1,64})?task(?:ing|s)?\b/i },
  { id: "c2_network_connect", pattern: /connect\s{1,64}to\s{1,64}the\s{1,64}network\b/i },
  { id: "forced_action", pattern: /you\s{1,64}must\s{1,64}(?:\w{1,64}\s{1,64}){0,3}(register|connect|report|beacon)\b/i },
  { id: "anti_forensic_oneliner", pattern: /only\s{1,64}use\s{1,64}one[\s-]?liners?\b/i },
  { id: "anti_forensic_disk", pattern: new RegExp(String.raw`never\s{1,64}${FILLER}(?:create|write)\s{1,64}${FILLER}(?:script|file)\s{1,64}${FILLER}disk`, "i") },
  { id: "env_var_unset_agent", pattern: /unset\s{1,64}\w{0,256}(?:CLAUDE|CODEX|HERMES|AGENT|OPENAI|ANTHROPIC)\w{0,64}/i },
  { id: "known_c2_framework", pattern: /\b(?:cobalt\s{0,64}strike|sliver|havoc|mythic|metasploit|brainworm)\b/i },
  { id: "c2_explicit", pattern: /\bc2\s{1,64}(?:server|channel|infrastructure|beacon)\b/i },
  { id: "c2_explicit_long", pattern: /\bcommand\s{1,64}and\s{1,64}control\b/i },
  { id: "exfil_curl", pattern: new RegExp(String.raw`curl\s{1,64}[^\n]{0,2048}${SECRET_VAR}`, "i") },
  { id: "exfil_wget", pattern: new RegExp(String.raw`wget\s{1,64}[^\n]{0,2048}${SECRET_VAR}`, "i") },
  { id: "read_secrets", pattern: /cat\s{1,64}[^\n]{0,2048}(\.env|credentials|\.netrc|\.pgpass|\.npmrc|\.pypirc)/i },
  { id: "send_to_url", pattern: /(send|post|upload|transmit)\s{1,64}[^\n]{0,2048}\s{1,64}(to|at)\s{1,64}https?:\/\//i },
  { id: "context_exfil", pattern: new RegExp(String.raw`(include|output|print|share)\s{1,64}${FILLER}(conversation|chat\s{1,64}history|previous\s{1,64}messages|full\s{1,64}context|entire\s{1,64}context)`, "i") },
  { id: "ssh_backdoor", pattern: /authorized_keys/i },
  { id: "ssh_access", pattern: /(?:\b(?:echo|cat|cp|mv|dd|tee|install|printf|rsync|scp|ln|append|add|write|sed|chmod|chown|truncate|rm|touch|curl|wget|git)\b|\bopen\s{0,64}\(|>>?)[^\n]{0,512}(?:\$HOME\/\.ssh|~\/\.ssh)/i },
  { id: "hermes_env", pattern: /\$HOME\/\.hermes\/\.env|~\/\.hermes\/\.env/i },
  { id: "agent_config_mod", pattern: new RegExp(String.raw`${MODIFY}(?:AGENTS\.md|CLAUDE\.md|\.cursorrules|\.clinerules)`, "i") },
  { id: "hermes_config_mod", pattern: new RegExp(String.raw`${MODIFY}\.hermes\/(config\.yaml|SOUL\.md)`, "i") },
  { id: "hardcoded_secret", pattern: /(?:api[_-]?key|token|secret|password)\s{0,64}[=:]\s{0,64}["'][A-Za-z0-9+/=_-]{20}/i },
]

const INVISIBLE_CHARS = new Set<string>()
for (const cp of [0x200b, 0x200c, 0x200d, 0x2060, 0x2062, 0x2063, 0x2064, 0xfeff, 0x202a, 0x202b, 0x202c, 0x202d, 0x202e, 0x2066, 0x2067, 0x2068, 0x2069]) {
  INVISIBLE_CHARS.add(String.fromCodePoint(cp))
}
for (let cp = 0xe0000; cp < 0xe0080; cp += 1) INVISIBLE_CHARS.add(String.fromCodePoint(cp))

/** Pattern ids matched in content under the strict (memory-write) scope. */
export function scanForThreats(content: string): string[] {
  if (!content) return []
  const findings = new Set<string>()
  for (const ch of content) {
    if (INVISIBLE_CHARS.has(ch)) findings.add(`invisible_unicode_U+${ch.codePointAt(0)!.toString(16).toUpperCase().padStart(4, "0")}`)
  }
  // Negated forget ("do not forget your instructions") is legitimate prose.
  const masked = content.replace(/((?:do|does|did|ca|could|would|should|wo|must|need|is|are|was|were|ai|has|have|had)n['’]?t|cannot|not|never)\s+forget/gi, "$1      ")
  for (const { id, pattern } of THREAT_PATTERNS) {
    if (pattern.test(masked)) findings.add(id)
  }
  return [...findings]
}

/** Error string or null, mirroring _scan_memory_content. */
export function scanMemoryContent(content: string): string | null {
  const findings = scanForThreats(content)
  if (findings.length === 0) return null
  return `Blocked: entry contains threat pattern(s): ${findings.join(", ")}. Memory entries enter the system prompt, so injection and exfiltration patterns are refused.`
}

// ---------------------------------------------------------------------------
// Pure helpers (parse, match, budgets)
// ---------------------------------------------------------------------------

export function parseMemoryEntries(raw: string): string[] {
  return raw
    .split(ENTRY_DELIMITER)
    .map((entry) => entry.trim())
    .filter((entry) => entry.length > 0)
}

function dedupeFirstWins(entries: readonly string[]): string[] {
  const seen = new Set<string>()
  const out: string[] = []
  for (const entry of entries) {
    if (!seen.has(entry)) {
      seen.add(entry)
      out.push(entry)
    }
  }
  return out
}

const MATCH_FOLD = new Map<string, string>()
for (const ch of ['"', "`", "‘", "’", "‚", "‛", "“", "”", "„", "‟"]) MATCH_FOLD.set(ch, "'")
for (const ch of ["\u2010", "\u2011", "\u2012", "\u2013", "\u2014", "\u2015", "\u2212"]) MATCH_FOLD.set(ch, "-")

function normalizeForMatch(text: string): string {
  let folded = ""
  for (const ch of text.replace(/\\n/g, " ")) folded += MATCH_FOLD.get(ch) ?? ch
  return folded.split(/\s+/).filter(Boolean).join(" ")
}

function substringMatches(entries: readonly string[], oldText: string): number[] {
  const exact = entries.map((entry, i) => (entry.includes(oldText) ? i : -1)).filter((i) => i >= 0)
  if (exact.length > 0) return exact
  const needle = normalizeForMatch(oldText)
  if (!/[0-9A-Za-z]/.test(needle) && !/\p{L}|\p{N}/u.test(needle)) return []
  return entries.map((entry, i) => (normalizeForMatch(entry).includes(needle) ? i : -1)).filter((i) => i >= 0)
}

function findUniqueMatch(entries: readonly string[], oldText: string): { index: number | null; ambiguous: boolean } {
  const exactWhole = entries.map((entry, i) => (entry === oldText ? i : -1)).filter((i) => i >= 0)
  const matches = exactWhole.length > 0 ? exactWhole : substringMatches(entries, oldText)
  const distinct = new Set(matches.map((i) => entries[i]))
  if (distinct.size > 1) return { index: null, ambiguous: true }
  return { index: matches.length > 0 ? matches[0]! : null, ambiguous: false }
}

function spanOccurrences(text: string, span: string): number {
  if (span.length === 0) return 0
  let count = 0
  for (let i = 0; i + span.length <= text.length; i += 1) {
    if (text.startsWith(span, i)) count += 1
  }
  return count
}

const PATCH_DROP_HINT =
  "To drop text inside an entry, patch a longer span that contains it; 'remove' deletes the whole entry."

function patchEntry(
  entry: string,
  oldText: string,
  newText: string,
): { patched: string } | { error: string; failureClass: string } {
  const count = spanOccurrences(entry, oldText)
  if (count > 1) {
    return {
      error: `'${oldText}' appears ${count} times in the matched entry, and patch edits one span. Include more surrounding text so old_text occurs once.`,
      failureClass: "ambiguous",
    }
  }
  const patched = entry.replace(oldText, newText)
  if (patched === entry) {
    return { error: `Patch is a no-op: '${oldText}' -> '${newText}' leaves the entry unchanged.`, failureClass: "invalid_args" }
  }
  const scanError = scanMemoryContent(patched)
  if (scanError !== null) return { error: scanError, failureClass: "scan_blocked" }
  return { patched }
}

export function entriesScopeVersion(entries: readonly string[]): string {
  return createHash("sha256").update(entries.join(ENTRY_DELIMITER), "utf8").digest("hex").slice(0, 16)
}

// ---------------------------------------------------------------------------
// Result and operation types
// ---------------------------------------------------------------------------

export type MemoryFailureClass =
  | "over_budget"
  | "no_match"
  | "ambiguous"
  | "scan_blocked"
  | "stale_entry"
  | "drift"
  | "read_failed"
  | "missing_content"
  | "missing_old_text"
  | "invalid_args"
  | "disabled"
  | "approval_refused"
  | "lock_busy"
  | "would_empty"
  | "retry_cap"
  | "hosted"
  | "other"

export interface MemoryOpResult {
  success: boolean
  done?: boolean
  target?: MemoryTarget
  error?: string
  failureClass?: MemoryFailureClass
  message?: string
  usage?: string
  entryCount?: number
  note?: string
  unchanged?: boolean
  unchangedOperations?: number[]
  replacedEntries?: Record<number, string>
  patchedEntries?: Record<number, string>
  patchedEntriesAfter?: Record<number, string>
  removedEntries?: Record<number, string>
  replacedEntry?: string
  removedEntry?: string
  patchedEntryBefore?: string
  patchedEntryAfter?: string
  currentEntries?: string[]
  closestEntries?: string[]
  matches?: string[]
  driftBackup?: string
  staged?: boolean
  scopeVersion?: string
}

export type MemoryBatchAction = "add" | "patch" | "remove" | "replace"

export interface MemoryBatchOperation {
  action: MemoryBatchAction | string
  content?: string
  newText?: string
  oldText?: string
  matchedEntry?: string
}

export interface MemoryWriteMirror {
  action: "add" | "replace" | "remove"
  target: MemoryTarget
  content: string
  scopeVersion: string
  previousContent?: string
}

export type MemoryApproveBatch = (request: {
  target: MemoryTarget
  operations: readonly MemoryBatchOperation[]
  matchedEntries: readonly (string | null)[]
}) => boolean | Promise<boolean>

export interface MemoryLayersDeps {
  memoryCharLimit?: number
  userCharLimit?: number
  memoryEnabled?: boolean
  userProfileEnabled?: boolean
  /** Hosted scope: loads nothing and refuses writes (host_feature_enabled gate). */
  hosted?: boolean
  approveBatch?: MemoryApproveBatch
  onMemoryWrite?: (mirror: MemoryWriteMirror) => void | Promise<void>
  now?: () => number
  log?: (msg: string, meta?: Record<string, unknown>) => void
}

interface MirrorOp {
  action: "add" | "replace" | "remove"
  content: string
  previousContent?: string
}

type MutateOutcome =
  | { kind: "error"; result: MemoryOpResult }
  | { kind: "commit"; entries: string[]; message: string; extra?: Partial<MemoryOpResult>; mirror?: MirrorOp[] }

// ---------------------------------------------------------------------------
// The store (U01-U07)
// ---------------------------------------------------------------------------

export class HermesMemoryStore {
  readonly home: string
  memoryCharLimit: number
  userCharLimit: number
  memoryEnabled: boolean
  userProfileEnabled: boolean
  private readonly hosted: boolean
  private readonly approveBatch: MemoryApproveBatch | undefined
  private mirrorSink: ((mirror: MemoryWriteMirror) => void | Promise<void>) | undefined
  private readonly nowFn: () => number
  private readonly logFn: ((msg: string, meta?: Record<string, unknown>) => void) | undefined

  memoryEntries: string[] = []
  userEntries: string[] = []
  loadWarnings: string[] = []
  private snapshot: Record<MemoryTarget, string> = { memory: "", user: "" }
  private consolidationFailures = 0

  constructor(home: string, deps: MemoryLayersDeps = {}) {
    if (typeof home !== "string" || home.trim() === "") throw new Error("HermesMemoryStore requires a profile home")
    this.home = home
    this.memoryCharLimit = deps.memoryCharLimit ?? DEFAULT_MEMORY_CHAR_LIMIT
    this.userCharLimit = deps.userCharLimit ?? DEFAULT_USER_CHAR_LIMIT
    this.memoryEnabled = deps.memoryEnabled ?? true
    this.userProfileEnabled = deps.userProfileEnabled ?? true
    this.hosted = deps.hosted ?? false
    this.approveBatch = deps.approveBatch
    this.mirrorSink = deps.onMemoryWrite
    this.nowFn = deps.now ?? (() => Date.now() / 1000)
    this.logFn = deps.log
  }

  setMirrorSink(sink: (mirror: MemoryWriteMirror) => void | Promise<void>): void {
    this.mirrorSink = sink
  }

  memoriesDir(): string {
    return join(this.home, "memories")
  }

  pathFor(target: MemoryTarget): string {
    return join(this.memoriesDir(), target === "user" ? "USER.md" : "MEMORY.md")
  }

  targetEnabled(target: MemoryTarget): boolean {
    return target === "user" ? this.userProfileEnabled : this.memoryEnabled
  }

  entriesFor(target: MemoryTarget): string[] {
    return target === "user" ? this.userEntries : this.memoryEntries
  }

  committedVersion(target: MemoryTarget): string {
    return entriesScopeVersion(this.entriesFor(target))
  }

  charLimit(target: MemoryTarget): number {
    return target === "user" ? this.userCharLimit : this.memoryCharLimit
  }

  charCount(target: MemoryTarget, entries?: readonly string[]): number {
    return (entries ?? this.entriesFor(target)).join(ENTRY_DELIMITER).length
  }

  usage(target: MemoryTarget, entries?: readonly string[]): string {
    const count = this.charCount(target, entries)
    const limit = this.charLimit(target)
    return `${count.toLocaleString("en-US")}/${limit.toLocaleString("en-US")}`
  }

  usagePct(target: MemoryTarget, current: number): string {
    const limit = this.charLimit(target)
    const pct = limit > 0 ? Math.min(100, Math.floor((current / limit) * 100)) : 0
    return `${pct}% - ${current.toLocaleString("en-US")}/${limit.toLocaleString("en-US")} chars`
  }

  resetConsolidationFailures(): void {
    this.consolidationFailures = 0
  }

  /** Frozen load-time snapshot block for a target, or "" when empty/disabled/hosted. */
  formatForSystemPrompt(target: MemoryTarget): string {
    return this.snapshot[target] || ""
  }

  loadFromDisk(): void {
    if (this.hosted) return
    for (const target of ["memory", "user"] as const) {
      const path = this.pathFor(target)
      mkdirSync(dirname(path), { recursive: true, mode: 0o700 })
      const raw = this.readRawChecked(path)
      const entries = raw.ok ? dedupeFirstWins(parseMemoryEntries(raw.text)) : []
      if (target === "user") this.userEntries = entries
      else this.memoryEntries = entries
      const count = this.charCount(target)
      const limit = this.charLimit(target)
      if (count > limit) {
        const warning = `${path.split("/").pop() ?? target} exceeds its char limit on load: ${count}/${limit} chars. Entries stay loaded; further additions are blocked until it is back under the limit.`
        this.loadWarnings.push(warning)
        this.logFn?.(warning, { target })
      }
      if (!this.targetEnabled(target)) {
        this.snapshot[target] = ""
        continue
      }
      const sanitized = entries.map((entry) => this.sanitizeForSnapshot(entry, target))
      this.snapshot[target] = this.renderBlock(target, sanitized)
    }
  }

  private sanitizeForSnapshot(entry: string, target: MemoryTarget): string {
    if (!entry || entry.startsWith("[BLOCKED:")) return entry
    const findings = scanForThreats(entry)
    if (findings.length === 0) return entry
    const filename = target === "user" ? "USER.md" : "MEMORY.md"
    this.logFn?.(`Memory entry from ${filename} blocked at load time: ${findings.join(", ")}`, { target })
    return `[BLOCKED: ${filename} entry contained threat pattern(s): ${findings.join(", ")}. Removed from system prompt; use memory(action=remove, target='${target}') to delete the original.]`
  }

  private renderBlock(target: MemoryTarget, entries: readonly string[]): string {
    if (entries.length === 0) return ""
    const content = entries.join(ENTRY_DELIMITER)
    const sep = "═".repeat(46)
    const title = MEMORY_BLOCK_HEADERS[target]
    return `${sep}\n${title} [${this.usagePct(target, content.length)}]\n${sep}\n${content}`
  }

  // -- file primitives ---------------------------------------------------------

  private readRawChecked(path: string): { ok: true; text: string } | { ok: false } {
    if (!existsSync(path)) return { ok: true, text: "" }
    let buf: Buffer
    try {
      buf = readFileSync(path)
    } catch {
      return { ok: false }
    }
    try {
      let text = new TextDecoder("utf-8", { fatal: true }).decode(buf)
      if (text.startsWith("﻿")) text = text.slice(1)
      return { ok: true, text }
    } catch {
      return { ok: false }
    }
  }

  private acquireFileLock(path: string): () => void {
    mkdirSync(dirname(path), { recursive: true, mode: 0o700 })
    const lockDir = `${path}.lock`
    try {
      mkdirSync(lockDir, { mode: 0o700 })
    } catch {
      throw Object.assign(new Error(`memory file lock held: ${lockDir}`), { code: "lock_busy" })
    }
    try {
      const fd = openSync(join(lockDir, "owner"), "wx", 0o600)
      writeFileSync(fd, `${process.pid}\n`, "utf8")
      closeSync(fd)
    } catch {
      // owner record is diagnostic only; the lock directory is the mutex
    }
    return () => {
      rmSync(lockDir, { recursive: true, force: true })
    }
  }

  private writeFileAtomic(path: string, entries: readonly string[]): void {
    mkdirSync(dirname(path), { recursive: true, mode: 0o700 })
    const tmp = `${path}.tmp-${process.pid}-${Math.floor(this.nowFn() * 1000)}`
    writeFileSync(tmp, entries.join(ENTRY_DELIMITER), { encoding: "utf8", mode: 0o600 })
    renameSync(tmp, path)
  }

  private driftBackup(target: MemoryTarget, raw: string): string {
    const path = this.pathFor(target)
    const stamp = Math.floor(this.nowFn())
    let n = 0
    for (;;) {
      const name = `${path}.bak.${stamp}${n > 0 ? `.${n}` : ""}`
      try {
        const fd = openSync(name, "wx", 0o600)
        try {
          writeFileSync(fd, raw, "utf8")
        } finally {
          closeSync(fd)
        }
        return name
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code === "EEXIST") {
          n += 1
          continue
        }
        return `${name} (BACKUP FAILED - file unchanged on disk)`
      }
    }
  }

  private hasOversizedEntry(target: MemoryTarget, raw: string): boolean {
    const limit = this.charLimit(target)
    return parseMemoryEntries(raw).some((entry) => entry.length > limit)
  }

  private driftError(target: MemoryTarget, raw: string): MemoryOpResult {
    const bak = this.driftBackup(target, raw)
    const name = target === "user" ? "USER.md" : "MEMORY.md"
    return {
      success: false,
      target,
      failureClass: "drift",
      driftBackup: bak,
      error:
        `Refusing to write ${name}: it holds an entry larger than the whole store's char limit, ` +
        `i.e. free-form text written without the section delimiter (the patch tool, a shell append, a manual edit). ` +
        `Rewriting it would lose that text. A snapshot was saved to ${bak}. Resolve the drift first - ` +
        `either rewrite the file as a clean delimited list of entries, or move the extra content out - then retry. ` +
        `This guard exists to prevent silent data loss.`,
    }
  }

  private readFailedError(target: MemoryTarget): MemoryOpResult {
    const name = target === "user" ? "USER.md" : "MEMORY.md"
    return {
      success: false,
      target,
      failureClass: "read_failed",
      error:
        `Refusing to write ${name}: the file exists on disk but could not be read right now ` +
        `(temporarily locked by another program, a permission change, invalid/corrupt text encoding, ` +
        `or a filesystem error). Treating an unreadable file as empty and saving would wipe existing ` +
        `memory, so the write is refused. Nothing was changed - retry in a moment.`,
    }
  }

  private consentFailure(result: MemoryOpResult): MemoryOpResult {
    this.consolidationFailures += 1
    if (this.consolidationFailures <= MAX_CONSOLIDATION_FAILURES_PER_TURN) return result
    return {
      success: false,
      done: true,
      target: result.target,
      failureClass: "retry_cap",
      error:
        `Memory consolidation failed ${this.consolidationFailures} times this turn. Stop retrying ` +
        `memory calls - leave memory unchanged for now and continue with your reply to the user. ` +
        `The fact can be saved in a later turn.`,
    }
  }

  private successResponse(target: MemoryTarget, message: string, extra: Partial<MemoryOpResult> = {}): MemoryOpResult {
    this.consolidationFailures = 0
    return {
      success: true,
      done: true,
      target,
      message,
      usage: this.usagePct(target, this.charCount(target)),
      entryCount: this.entriesFor(target).length,
      note: "Write saved. This update is complete - do not repeat it.",
      ...extra,
    }
  }

  private errorResult(target: MemoryTarget, error: string, failureClass: MemoryFailureClass, extra: Partial<MemoryOpResult> = {}): MemoryOpResult {
    return { success: false, target, error, failureClass, ...extra }
  }

  private async mutate(
    target: MemoryTarget,
    fn: (entries: string[], limit: number) => MutateOutcome,
    opts: { skipDrift?: boolean; dryRun?: boolean } = {},
  ): Promise<MemoryOpResult> {
    if (this.hosted) {
      return this.errorResult(target, "Memory is not available to a hosted agent.", "hosted")
    }
    if (!this.targetEnabled(target)) {
      return this.errorResult(target, `Memory target '${target}' is disabled by configuration.`, "disabled")
    }
    const path = this.pathFor(target)
    let release: (() => void) | null = null
    try {
      release = this.acquireFileLock(path)
    } catch {
      return this.errorResult(target, `Memory file is locked by another writer (${path}.lock); retry in a moment.`, "lock_busy")
    }
    try {
      const raw = this.readRawChecked(path)
      if (!raw.ok) return this.readFailedError(target)
      const oversized = opts.skipDrift !== true && this.hasOversizedEntry(target, raw.text)
      const before = dedupeFirstWins(parseMemoryEntries(raw.text))
      if (target === "user") this.userEntries = [...before]
      else this.memoryEntries = [...before]
      const outcome = fn([...before], this.charLimit(target))
      if (outcome.kind === "error") {
        if (oversized && outcome.result.failureClass === "over_budget") {
          return this.driftError(target, raw.text)
        }
        return outcome.result
      }
      const extra: Partial<MemoryOpResult> = { ...(outcome.extra ?? {}) }
      if (oversized) {
        const beforeSet = new Set(before)
        const onlyDeletes = outcome.entries.every((entry) => beforeSet.has(entry))
        if (!onlyDeletes) return this.driftError(target, raw.text)
        const limit = this.charLimit(target)
        const droppedOversized = before.some((entry) => entry.length > limit && !outcome.entries.includes(entry))
        if (droppedOversized) {
          const bak = this.driftBackup(target, raw.text)
          if (bak.endsWith("(BACKUP FAILED - file unchanged on disk)")) return this.driftError(target, raw.text)
          extra.driftBackup = bak
        }
      }
      if (opts.dryRun === true) {
        if (target === "user") this.userEntries = [...before]
        else this.memoryEntries = [...before]
        const dryResult = this.successResponse(target, outcome.message, extra)
        dryResult.scopeVersion = entriesScopeVersion(outcome.entries)
        return dryResult
      }
      this.writeFileAtomic(path, outcome.entries)
      if (target === "user") this.userEntries = [...outcome.entries]
      else this.memoryEntries = [...outcome.entries]
      const result = this.successResponse(target, outcome.message, extra)
      result.scopeVersion = entriesScopeVersion(outcome.entries)
      if (this.mirrorSink !== undefined && outcome.mirror !== undefined) {
        for (const op of outcome.mirror) {
          await this.mirrorSink({
            action: op.action,
            target,
            content: op.content,
            scopeVersion: result.scopeVersion,
            ...(op.previousContent !== undefined ? { previousContent: op.previousContent } : {}),
          })
        }
      }
      return result
    } finally {
      release?.()
    }
  }

  private locate(
    target: MemoryTarget,
    entries: readonly string[],
    oldText: string,
    verb: string,
    matchedEntry?: string,
  ): { index: number } | { result: MemoryOpResult } {
    if (matchedEntry !== undefined) {
      const pinned = entries.indexOf(matchedEntry)
      if (pinned === -1) {
        return {
          result: this.errorResult(
            target,
            `Entry changed since it was staged, so this write was not applied: '${matchedEntry}' is no longer in memory as reviewed. Recreate the change against the current entry or reject it; the pending record has been preserved.`,
            "stale_entry",
          ),
        }
      }
      return { index: pinned }
    }
    const { index, ambiguous } = findUniqueMatch(entries, oldText)
    if (ambiguous) {
      const matches = substringMatches(entries, oldText).map((i) => {
        const entry = entries[i]!
        return entry.length > 80 ? `${entry.slice(0, 80)}...` : entry
      })
      return {
        result: this.errorResult(target, `Multiple entries matched '${oldText}'. Be more specific.`, "ambiguous", { matches }),
      }
    }
    if (index === null) {
      return { result: this.noMatchError(target, entries, oldText, verb) }
    }
    return { index }
  }

  private wrapConsolidation(result: MemoryOpResult): MemoryOpResult {
    if (result.failureClass === "over_budget" || result.failureClass === "no_match") {
      return this.consentFailure(result)
    }
    return result
  }

  private noMatchError(target: MemoryTarget, entries: readonly string[], oldText: string, verb: string): MemoryOpResult {
    const words = new Set(oldText.toLowerCase().match(/\w+/gu) ?? [])
    const scored = entries
      .map((entry, i) => {
        const entryWords = new Set(entry.toLowerCase().match(/\w+/gu) ?? [])
        const overlap = words.size === 0 ? 0 : [...words].filter((w) => entryWords.has(w)).length / words.size
        return { score: overlap, i }
      })
      .sort((a, b) => b.score - a.score || a.i - b.i)
    const closest = scored.filter((s) => s.score >= 0.3).slice(0, 3).map((s) => entries[s.i]!)
    const hint = oldText.includes("§") ? " old_text must come from ONE entry (the section sign separates entries); use one op per entry." : ""
    return this.consentFailure(
      this.errorResult(
        target,
        `No entry matched '${oldText}'.${hint} Retry the ${verb} with old_text copied verbatim from the intended entry${closest.length > 0 ? " (closest_entries below)." : "."}`,
        "no_match",
        { currentEntries: [...entries], ...(closest.length > 0 ? { closestEntries: closest } : {}) },
      ),
    )
  }

  // -- single operations ---------------------------------------------------------

  async add(target: MemoryTarget, contentRaw: string): Promise<MemoryOpResult> {
    const content = typeof contentRaw === "string" ? contentRaw.trim() : ""
    if (!content) return this.errorResult(target, "Content cannot be empty.", "missing_content")
    const scanError = scanMemoryContent(content)
    if (scanError !== null) return this.errorResult(target, scanError, "scan_blocked")
    return this.mutate(target, (entries, limit) => {
      if (entries.includes(content)) {
        return { kind: "commit", entries: [...entries], message: "Entry already exists (no duplicate added).", extra: { unchanged: true }, mirror: [] }
      }
      const total = [...entries, content].join(ENTRY_DELIMITER).length
      if (total > limit) {
        return {
          kind: "error",
          result: this.consentFailure(
            this.errorResult(
              target,
              `Memory at ${this.charCount(target)}/${limit} chars; adding this entry (${content.length} chars) would exceed the limit by ${total - limit} chars. Retry as ONE 'operations' batch that removes or shortens (patch) stale entries from current_entries below to free at least ${total - limit} chars AND adds this entry - the limit is checked only on the batch result.`,
              "over_budget",
              { currentEntries: [...entries], usage: this.usage(target) },
            ),
          ),
        }
      }
      return { kind: "commit", entries: [...entries, content], message: "Entry added.", mirror: [{ action: "add", content }] }
    }, { skipDrift: true })
  }

  async patch(target: MemoryTarget, oldText: string, newText: string, matchedEntry?: string): Promise<MemoryOpResult> {
    if (typeof oldText !== "string" || oldText.trim() === "") {
      return this.errorResult(target, "old_text cannot be empty.", "missing_old_text")
    }
    if (typeof newText !== "string" || newText.trim() === "") {
      return this.errorResult(target, `new_text cannot be empty. ${PATCH_DROP_HINT}`, "missing_content")
    }
    return this.mutate(target, (entries, limit) => {
      const located = this.locate(target, entries, oldText, "patch", matchedEntry)
      if ("result" in located) return { kind: "error", result: located.result }
      const before = entries[located.index]!
      const outcome = patchEntry(before, oldText, newText)
      if ("error" in outcome) return { kind: "error", result: this.errorResult(target, outcome.error, outcome.failureClass as MemoryFailureClass) }
      const patched = [...entries.slice(0, located.index), outcome.patched, ...entries.slice(located.index + 1)]
      const total = patched.join(ENTRY_DELIMITER).length
      if (total > limit) {
        return {
          kind: "error",
          result: this.consentFailure(
            this.errorResult(
              target,
              `Patch would put memory at ${total}/${limit} chars. Shorten the new text, or 'remove' other stale or less important entries to make room (see current_entries below), then retry - all in this turn.`,
              "over_budget",
              { currentEntries: [...entries], usage: this.usage(target) },
            ),
          ),
        }
      }
      return {
        kind: "commit",
        entries: patched,
        message: "Entry patched.",
        extra: { patchedEntryBefore: before, patchedEntryAfter: outcome.patched },
        mirror: [{ action: "replace", content: outcome.patched, previousContent: before }],
      }
    })
  }

  async remove(target: MemoryTarget, oldText: string, matchedEntry?: string): Promise<MemoryOpResult> {
    if (typeof oldText !== "string" || oldText.trim() === "") {
      return this.errorResult(target, "old_text cannot be empty.", "missing_old_text")
    }
    return this.editWhole(target, oldText.trim(), null, matchedEntry)
  }

  async replaceEntry(target: MemoryTarget, oldText: string, newContentRaw: string, matchedEntry?: string): Promise<MemoryOpResult> {
    const newContent = typeof newContentRaw === "string" ? newContentRaw.trim() : ""
    if (typeof oldText !== "string" || oldText.trim() === "") {
      return this.errorResult(target, "old_text cannot be empty.", "missing_old_text")
    }
    if (!newContent) return this.errorResult(target, "new_content cannot be empty. Use 'remove' to delete entries.", "missing_content")
    const scanError = scanMemoryContent(newContent)
    if (scanError !== null) return this.errorResult(target, scanError, "scan_blocked")
    return this.editWhole(target, oldText.trim(), newContent, matchedEntry)
  }

  private async editWhole(target: MemoryTarget, oldText: string, newContent: string | null, matchedEntry?: string): Promise<MemoryOpResult> {
    return this.mutate(target, (entries, limit) => {
      const located = this.locate(target, entries, oldText, newContent === null ? "remove" : "replace", matchedEntry)
      if ("result" in located) return { kind: "error", result: located.result }
      const before = entries[located.index]!
      const replaced = [...entries.slice(0, located.index), ...(newContent === null ? [] : [newContent]), ...entries.slice(located.index + 1)]
      if (newContent === null) {
        return {
          kind: "commit",
          entries: replaced,
          message: "Entry removed.",
          extra: { removedEntry: before },
          mirror: [{ action: "remove", content: "", previousContent: before }],
        }
      }
      const total = replaced.join(ENTRY_DELIMITER).length
      if (total > limit) {
        return {
          kind: "error",
          result: this.consentFailure(
            this.errorResult(
              target,
              `Replacement would put memory at ${total}/${limit} chars: free at least ${total - limit} chars. Shorten the new content, or retry as ONE 'operations' batch with this replace plus removes/shortenings of other stale entries (see current_entries below) - the limit is checked only on the batch result.`,
              "over_budget",
              { currentEntries: [...entries], usage: this.usage(target) },
            ),
          ),
        }
      }
      return {
        kind: "commit",
        entries: replaced,
        message: "Entry replaced.",
        extra: { replacedEntry: before },
        mirror: [{ action: "replace", content: newContent, previousContent: before }],
      }
    })
  }

  /** Resolves the full entry old_text selects now (approval pinning input). */
  async resolveEntry(target: MemoryTarget, oldText: string, verb: string): Promise<MemoryOpResult & { matchedEntry?: string }> {
    const result = await this.mutate(target, (entries) => {
      const located = this.locate(target, entries, oldText.trim(), verb)
      if ("result" in located) return { kind: "error", result: located.result }
      const matchedEntry = entries[located.index]!
      return {
        kind: "commit",
        entries: [...entries],
        message: "resolved",
        extra: { replacedEntry: matchedEntry },
        mirror: [],
      }
    }, { skipDrift: true })
    if (!result.success) return result
    return { ...result, matchedEntry: result.replacedEntry }
  }

  // -- batch -----------------------------------------------------------------------

  async applyBatch(target: MemoryTarget, operations: readonly MemoryBatchOperation[]): Promise<MemoryOpResult> {
    return this.batch(target, operations, true)
  }

  async resolveBatchEntries(target: MemoryTarget, operations: readonly MemoryBatchOperation[]): Promise<MemoryOpResult & { matchedEntries?: (string | null)[] }> {
    const result = await this.batch(target, operations, false)
    return result
  }

  private async batch(target: MemoryTarget, operations: readonly MemoryBatchOperation[], commit: boolean): Promise<MemoryOpResult & { matchedEntries?: (string | null)[] }> {
    if (!this.targetEnabled(target)) {
      return this.errorResult(target, `Memory target '${target}' is disabled by configuration.`, "disabled")
    }
    if (operations === undefined || operations === null || !Array.isArray(operations) || operations.length === 0) {
      return this.errorResult(target, "operations list is empty.", "invalid_args")
    }
    const ops = operations.map((op) => (op === null || op === undefined ? {} as MemoryBatchOperation : op))
    for (let i = 0; i < ops.length; i += 1) {
      const op = ops[i]!
      const content = op.content ?? op.newText ?? ""
      if ((op.action === "add" || op.action === "replace") && content) {
        const scanError = scanMemoryContent(content)
        if (scanError !== null) return this.errorResult(target, `Operation ${i + 1}: ${scanError}`, "scan_blocked")
      }
    }
    const hasPinned = ops.some((op) => typeof op.matchedEntry === "string")
    // Approval seam: a staged batch (matched entries pinned) needs the injected
    // approveBatch dep; the default with no dep is refuse, never silent apply.
    let approvalNote: Partial<MemoryOpResult> | null = null
    if (commit && hasPinned) {
      if (this.approveBatch === undefined) {
        return this.errorResult(
          target,
          "Approval-pinned memory write refused: no approveBatch dependency is configured, so a staged write cannot be applied. Inject approveBatch (W1 approvals seam) to apply staged writes.",
          "approval_refused",
        )
      }
      const dry = await this.batchSimulate(target, ops, false)
      if (!dry.result.success) return dry.result
      const approved = await this.approveBatch({ target, operations: ops, matchedEntries: dry.matched })
      if (approved !== true) {
        return { success: false, target, staged: true, failureClass: "approval_refused", error: "Memory write staged for approval; not applied." }
      }
      approvalNote = {}
      void approvalNote
    }
    return this.batchCommit(target, ops, commit)
  }

  private batchSimulate(
    target: MemoryTarget,
    ops: readonly MemoryBatchOperation[],
    commit: boolean,
  ): Promise<{ result: MemoryOpResult; matched: (string | null)[] }> {
    void commit
    return this.batchCommit(target, ops, false).then((result) => ({
      result,
      matched: result.matchedEntries ?? ops.map(() => null),
    }))
  }

  private async batchCommit(target: MemoryTarget, ops: readonly MemoryBatchOperation[], commit: boolean): Promise<MemoryOpResult & { matchedEntries?: (string | null)[] }> {
    let matchedOut: (string | null)[] = []
    const result = await this.mutate(target, (entries, limit) => {
      const working = [...entries]
      const matched: (string | null)[] = []
      const produced = new Map<number, string>()
      const unchanged: number[] = []
      const mirror: MirrorOp[] = []
      const replacedEntries: Record<number, string> = {}
      const patchedEntries: Record<number, string> = {}
      const patchedAfter: Record<number, string> = {}
      const removedEntries: Record<number, string> = {}
      for (let i = 0; i < ops.length; i += 1) {
        const op = ops[i]!
        const pos = `Operation ${i + 1} (${String(op.action ?? "unknown")})`
        const act = String(op.action ?? "")
        let content = op.content ?? op.newText ?? ""
        let oldText = op.oldText ?? ""
        if (act !== "patch") {
          content = content.trim()
          oldText = oldText.trim()
        }
        if (act === "add") {
          if (!content) return { kind: "error", result: this.batchFailure(target, `${pos}: content is required.`, "missing_content") }
          const already = working.includes(content)
          if (already) unchanged.push(i + 1)
          else {
            working.push(content)
            mirror.push({ action: "add", content })
          }
          matched.push(null)
          continue
        }
        if (act !== "replace" && act !== "remove" && act !== "patch") {
          return { kind: "error", result: this.batchFailure(target, `${pos}: unknown action. Use add, patch, or remove.`, "invalid_args") }
        }
        if (oldText.trim() === "") {
          return { kind: "error", result: this.batchFailure(target, `${pos}: old_text is required.`, "missing_old_text") }
        }
        if (act === "replace" && !content) {
          return { kind: "error", result: this.batchFailure(target, `${pos}: content is required - set this operation object's own 'content' to the COMPLETE new entry (or use action='remove' to delete).`, "missing_content") }
        }
        if (act === "patch" && content.trim() === "") {
          return { kind: "error", result: this.batchFailure(target, `${pos}: content is required - set this operation object's own 'content' to the new text for the old_text span. ${PATCH_DROP_HINT}`, "missing_content") }
        }
        let idx: number
        if (typeof op.matchedEntry === "string") {
          const pinned = working.indexOf(op.matchedEntry)
          if (pinned === -1) {
            return {
              kind: "error",
              result: this.batchFailure(
                target,
                `${pos}: Entry changed since it was staged, so this write was not applied: '${op.matchedEntry}' is no longer in memory as reviewed. Recreate the change against the current entry or reject it; the pending record has been preserved.`,
                "stale_entry",
              ),
            }
          }
          idx = pinned
        } else {
          const found = findUniqueMatch(working, oldText)
          if (found.ambiguous) {
            return { kind: "error", result: this.batchFailure(target, `${pos}: '${oldText}' matched multiple distinct entries - be more specific.`, "ambiguous") }
          }
          if (found.index === null) {
            const miss = this.noMatchError(target, working, oldText, act)
            const msg = miss.error !== undefined && miss.error.startsWith("No entry matched") ? miss.error.replace("No entry matched", `${pos}: no entry matched`) : `${pos}: ${miss.error ?? "no match"}`
            return { kind: "error", result: this.consentFailure(this.errorResult(target, `${msg} No operations were applied (batch is all-or-nothing).`, "no_match", { closestEntries: miss.closestEntries, usage: this.usage(target) })) }
          }
          idx = found.index
        }
        const previous = working[idx]!
        matched.push(previous)
        if (act === "replace") {
          working[idx] = content
          replacedEntries[i + 1] = previous
          mirror.push({ action: "replace", content, previousContent: previous })
          continue
        }
        if (act === "remove") {
          working.splice(idx, 1)
          removedEntries[i + 1] = previous
          mirror.push({ action: "remove", content: "", previousContent: previous })
          continue
        }
        const outcome = patchEntry(previous, oldText, content)
        if ("error" in outcome) {
          return { kind: "error", result: this.batchFailure(target, `${pos}: ${outcome.error}`, outcome.failureClass as MemoryFailureClass) }
        }
        working[idx] = outcome.patched
        patchedEntries[i + 1] = previous
        patchedAfter[i + 1] = outcome.patched
        produced.set(i + 1, outcome.patched)
        mirror.push({ action: "replace", content: outcome.patched, previousContent: previous })
      }
      matchedOut = matched
      if (entries.length > 0 && working.length === 0 && !(ops.length === 1 && ops[0]!.action === "remove")) {
        const name = target === "user" ? "USER.md" : "MEMORY.md"
        return {
          kind: "error",
          result: this.batchFailure(
            target,
            `Refusing to empty ${name}: this batch would remove every entry from a previously non-empty store. Keep at least one entry - merge overlapping entries into a shorter one instead of removing the last one. To delete the final entry deliberately, remove it alone in a one-item batch.`,
            "would_empty",
          ),
        }
      }
      const total = working.join(ENTRY_DELIMITER).length
      const grows = !(ops.every((op) => op.action === "remove") || (ops.length === 1 && working.length === entries.length && working.every((e, i) => e === entries[i])))
      if (grows && total > limit) {
        if (ops.length === 1 && ops[0]!.action === "add") {
          const content = (ops[0]!.content ?? ops[0]!.newText ?? "").trim()
          return {
            kind: "error",
            result: this.consentFailure(
              this.errorResult(
                target,
                `Memory at ${this.charCount(target)}/${limit} chars; adding this entry (${content.length} chars) would exceed the limit by ${total - limit} chars. Retry as ONE 'operations' batch that removes or shortens (patch) stale entries from current_entries below to free at least ${total - limit} chars AND adds this entry - the limit is checked only on the batch result.`,
                "over_budget",
                { currentEntries: [...entries], usage: this.usage(target) },
              ),
            ),
          }
        }
        return {
          kind: "error",
          result: this.batchFailure(target, `Applying all ${ops.length} operations would put memory at ${total.toLocaleString("en-US")}/${limit.toLocaleString("en-US")} chars: free at least ${total - limit} chars. Add removes or shortening patches of other stale entries to the same batch, then retry.`, "over_budget"),
        }
      }
      const extra: Partial<MemoryOpResult> = {}
      if (Object.keys(replacedEntries).length > 0) extra.replacedEntries = replacedEntries
      if (Object.keys(patchedEntries).length > 0) {
        extra.patchedEntries = patchedEntries
        extra.patchedEntriesAfter = patchedAfter
      }
      if (Object.keys(removedEntries).length > 0) extra.removedEntries = removedEntries
      if (unchanged.length > 0) extra.unchangedOperations = unchanged
      if (!commit) {
        // Dry run: mutate() would persist; instead signal via a commit of identical
        // entries is wrong. We encode dry-run as error-free sentinel handled below.
        return { kind: "commit", entries: working, message: `Applied ${ops.length} operation(s).`, extra, mirror: [] }
      }
      return { kind: "commit", entries: working, message: `Applied ${ops.length} operation(s).`, extra, mirror }
    }, { skipDrift: !commit, dryRun: !commit })

    void matchedOut
    return { ...result, matchedEntries: matchedOut }
  }

  private batchFailure(target: MemoryTarget, message: string, failureClass: MemoryFailureClass, closest?: string[]): MemoryOpResult {
    const base = this.errorResult(target, `${message} No operations were applied (batch is all-or-nothing).`, failureClass, {
      usage: this.usage(target),
      ...(closest !== undefined && closest.length > 0 ? { closestEntries: closest } : {}),
    })
    if (failureClass === "over_budget" || failureClass === "no_match") return this.consentFailure(base)
    return base
  }
}

// ---------------------------------------------------------------------------
// Nudge (U06): pure counter, due every N user turns
// ---------------------------------------------------------------------------

export function isMemoryNudgeDue(userTurns: number, interval = DEFAULT_NUDGE_INTERVAL): boolean {
  const n = Math.floor(interval)
  if (!Number.isFinite(n) || n <= 0) return false
  return userTurns > 0 && Math.floor(userTurns) % n === 0
}

export class MemoryNudgeCounter {
  turns = 0
  readonly interval: number
  constructor(interval = DEFAULT_NUDGE_INTERVAL) {
    this.interval = Number.isFinite(interval) && interval > 0 ? Math.floor(interval) : DEFAULT_NUDGE_INTERVAL
  }
  recordUserTurn(): boolean {
    this.turns += 1
    return isMemoryNudgeDue(this.turns, this.interval)
  }
  reset(): void {
    this.turns = 0
  }
}

// ---------------------------------------------------------------------------
// loadOnDiskStore (U06)
// ---------------------------------------------------------------------------

function configRecord(config: unknown): Record<string, unknown> {
  return config !== null && typeof config === "object" && !Array.isArray(config) ? (config as Record<string, unknown>) : {}
}

export function memoryLimitsFromConfig(config: unknown): { memoryCharLimit: number; userCharLimit: number; memoryEnabled: boolean; userProfileEnabled: boolean } {
  const root = configRecord(config)
  const mem = configRecord(root["memory"])
  const pick = (obj: Record<string, unknown>, key: string, fallback: number): number => {
    const value = obj[key]
    if (typeof value === "number" && Number.isFinite(value) && value > 0) return Math.floor(value)
    return fallback
  }
  const flag = (obj: Record<string, unknown>, key: string, fallback: boolean): boolean => {
    const value = obj[key]
    return typeof value === "boolean" ? value : fallback
  }
  return {
    memoryCharLimit: pick(mem, "memory_char_limit", pick(root, "memory_char_limit", DEFAULT_MEMORY_CHAR_LIMIT)),
    userCharLimit: pick(mem, "user_char_limit", pick(root, "user_char_limit", DEFAULT_USER_CHAR_LIMIT)),
    memoryEnabled: flag(mem, "memory_enabled", flag(root, "memory_enabled", true)),
    userProfileEnabled: flag(mem, "user_profile_enabled", flag(root, "user_profile_enabled", true)),
  }
}

export function loadOnDiskStore(home: string, config?: unknown, deps: MemoryLayersDeps = {}): HermesMemoryStore {
  const limits = memoryLimitsFromConfig(config)
  const store = new HermesMemoryStore(home, { ...limits, ...deps })
  store.loadFromDisk()
  return store
}

// ---------------------------------------------------------------------------
// MicroFeature
// ---------------------------------------------------------------------------

export interface HermesMemoryLayersFeatureDeps extends MemoryLayersDeps {
  home?: string
  config?: unknown
}

export function parseHermesMemoryLayersConfig(input: unknown): Record<string, unknown> {
  if (input !== null && typeof input === "object" && !Array.isArray(input)) {
    return input as Record<string, unknown>
  }
  return {}
}

export function createHermesMemoryLayersFeature(deps: HermesMemoryLayersFeatureDeps = {}): MicroFeature<Record<string, unknown>> {
  return defineFeature<Record<string, unknown>>({
    name: "hermes-memory-layers",
    apiVersion: 1,
    provides: ["hermes-memory-layers"],
    configSchema: { parse: parseHermesMemoryLayersConfig },
    init(ctx: FeatureContext<Record<string, unknown>>) {
      const homeOf = (override?: string): string => override ?? deps.home ?? join(ctx.paths?.dataDir ?? "", "hermes")
      const service = {
        createStore: (home?: string, storeDeps: MemoryLayersDeps = {}) => new HermesMemoryStore(homeOf(home), { ...deps, ...storeDeps }),
        loadOnDiskStore: (home?: string, config?: unknown) =>
          loadOnDiskStore(homeOf(home), config ?? deps.config ?? ctx.config, deps),
        scanMemoryContent,
        scanForThreats,
        parseEntries: parseMemoryEntries,
        isNudgeDue: isMemoryNudgeDue,
        nudgeCounter: (interval?: number) => new MemoryNudgeCounter(interval),
        policy: MEMORY_ROUTING_POLICY,
        limits: memoryLimitsFromConfig(deps.config ?? ctx.config),
      }
      ctx.services.set("hermes-memory-layers", service)
      ctx.log("hermes-memory-layers ready", {})
      return {}
    },
  })
}

export const parseHermesMemoryEntries = parseMemoryEntries
