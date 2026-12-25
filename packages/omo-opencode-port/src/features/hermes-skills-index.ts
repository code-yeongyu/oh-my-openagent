// Hermes-parity reimplementation (Nous Research Hermes Agent, MIT).
// Source behavior: `hermes-agent` agent/skill_utils.py lines 34-620+
// (tiered discovery K01, trusted-project quarantine K02, frontmatter
// K03/K04, disable/gates K10, external/create resolution V09),
// tools/skills_tool.py (index caching K05, skills_list K07, skill_view
// K08, plugin skills K11), agent/prompt_builder.py (prompt rendering
// K06), tools/gateway_skills.py (gateway rows in list K12, fetch owned
// by hermes-skills-hub). W6 rows H308-H321 + H342 (K01-K14, V09).
//
// The service registered as "hermes-skills-index-service" satisfies the
// W5 shells in hermes-tools-skills-memory.ts: list() backs skills_list,
// view() backs skill_view (invokeService tries those method names, then
// execute()). No timers (TTL runs on an injected clock), no network
// (gateway fetches are an injected dep), no shell. Discovery reads real
// SKILL.md trees under the resolved skills roots only.

import { createHash } from "node:crypto"
import { existsSync, lstatSync, mkdirSync, readdirSync, readFileSync, realpathSync, renameSync, statSync, writeFileSync } from "node:fs"
import { basename, dirname, join, relative, resolve, sep } from "node:path"
import { defineFeature, type FeatureContext, type MicroFeature } from "../kernel/micro-feature.ts"
import { scanForThreats } from "./hermes-memory-layers.ts"
import { renderHermesSkillsIndex } from "./hermes-prompt-assembly.ts"

// ---------------------------------------------------------------------------
// Constants K01/K05/K10
// ---------------------------------------------------------------------------

export const ESSENTIAL_SKILLS: ReadonlySet<string> = new Set(["hermes-agent"])
export const SKILL_SUPPORT_DIRS: readonly string[] = ["references", "templates", "scripts", "assets"]
const SUPPORT_DIR_SET = new Set(SKILL_SUPPORT_DIRS)
const SKIPPED_DIR_NAMES = new Set([...SKILL_SUPPORT_DIRS, ".archive", ".locks", ".git", "node_modules", "__pycache__"])
export const SKILL_INDEX_TTL_MS = 30_000
export const SKILL_ROOT_CACHE_MAX = 64
export const SKILL_PARSE_MEMO_MAX = 4096
export const SKILL_PARSE_MEMO_MAX_BYTES = 256 * 1024
export const SKILL_PROMPT_SNAPSHOT_LRU_MAX = 128
export const SKILL_DISCOVERY_MAX_DEPTH = 6
export const SKILL_NAME_DISPLAY_MAX = 64
export const DEFAULT_SKILL_INDEX_DESC_LIMIT = 60
export const MAX_SKILL_INDEX_DESC_LIMIT = 1024
const PARSER_IDENTITY = "hermes-skills-yaml-subset-v1"
const FLAT_EXCLUDED_BASENAMES = new Set(["SKILL.md", "DESCRIPTION.md", "README.md"])

export type HermesSkillRootKind = "trusted-project" | "local" | "create" | "external"
export const SKILL_ROOT_TIERS: Record<HermesSkillRootKind, number> = {
  "trusted-project": 0,
  local: 1,
  create: 2,
  external: 3,
}

export interface HermesSkillRoot {
  path: string
  kind: HermesSkillRootKind
  tier: number
}

export interface HermesRequiredEnvVar {
  name: string
  prompt?: string
  help?: string
  required_for?: string
  optional?: boolean
}

export interface HermesSkillEntry {
  name: string
  displayName: string
  loadName: string
  description: string
  category?: string
  version?: string
  author?: string
  license?: string
  platforms: string[]
  tags: string[]
  relatedSkills: string[]
  config?: unknown
  environments: string[]
  requiresApps: string[]
  requiredEnvironmentVariables: HermesRequiredEnvVar[]
  requiredCommands: string[]
  compatibility?: string
  frontmatter: Record<string, unknown>
  path: string
  dir: string
  rootPath: string
  rootKind: HermesSkillRootKind | "plugin" | "gateway"
  tier: number
  source: "file" | "flat" | "plugin" | "gateway"
  hash: string
  sizeBytes: number
  project: boolean
  state: "winner" | "shadowed" | "ambiguous" | "quarantined"
  shadowedBy?: string
  ambiguousWith?: string[]
  plugin?: string
  provider?: string
  origin?: string
  slug?: string
  content?: string
  disabled: boolean
  platformGated: boolean
}

export interface HermesSkillsConfig {
  disabled: string[]
  platformDisabled: Record<string, string[]>
  trustedProjectDirs: string[]
  projectDiscovery: boolean
  externalDirs: string[]
  createDir?: string
  indexDescLimit: number
  compactCategories: string[]
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value)
}

function stringList(value: unknown): string[] {
  if (Array.isArray(value)) return value.filter((v): v is string => typeof v === "string")
  if (typeof value === "string" && value !== "") return [value]
  return []
}

function skillsBlockOf(input: unknown): Record<string, unknown> {
  if (!isRecord(input)) return {}
  if (isRecord(input["skills"])) return input["skills"]
  if (isRecord(input["hermes"]) && isRecord(input["hermes"]["skills"])) return input["hermes"]["skills"]
  return input
}

/** Normalizes a raw config (flat, {skills}, or {hermes:{skills}}) into the typed skills config. */
export function normalizeHermesSkillsConfig(input: unknown): HermesSkillsConfig {
  const raw = skillsBlockOf(input)
  const platformDisabled: Record<string, string[]> = {}
  if (isRecord(raw["platform_disabled"])) {
    for (const [platform, names] of Object.entries(raw["platform_disabled"])) {
      platformDisabled[platform] = stringList(names)
    }
  }
  const descRaw = raw["index_desc_limit"]
  const indexDescLimit =
    typeof descRaw === "number" && Number.isFinite(descRaw) && descRaw > 0
      ? Math.min(MAX_SKILL_INDEX_DESC_LIMIT, Math.floor(descRaw))
      : DEFAULT_SKILL_INDEX_DESC_LIMIT
  return {
    disabled: stringList(raw["disabled"]),
    platformDisabled,
    trustedProjectDirs: stringList(raw["trusted_project_dirs"]),
    projectDiscovery: raw["project_discovery"] !== false,
    externalDirs: stringList(raw["external_dirs"]),
    ...(typeof raw["create_dir"] === "string" && raw["create_dir"] !== "" ? { createDir: raw["create_dir"] } : {}),
    indexDescLimit,
    compactCategories: stringList(raw["compact_categories"]),
  }
}

export function normalizeHermesPlatform(platform: string): string {
  const p = platform.toLowerCase()
  if (p === "darwin") return "macos"
  if (p === "win32") return "windows"
  return p
}

/** `~`/`${VAR}` expansion; relative paths resolve against the profile home. */
export function expandSkillPath(entry: string, home: string, env: Record<string, string | undefined>): string {
  let out = entry
  out = out.replace(/\$\{([A-Za-z_][A-Za-z0-9_]*)\}/g, (_m, name: string) => env[name] ?? "")
  out = out.replace(/\$([A-Za-z_][A-Za-z0-9_]*)/g, (_m, name: string) => env[name] ?? "")
  if (out === "~") return home
  if (out.startsWith("~/")) return join(home, out.slice(2))
  if (out.startsWith("~")) return join(home, out.slice(1))
  if (out.startsWith("/")) return resolve(out)
  return resolve(join(home, out))
}

/** Display form of the create dir: `~/...` when it lives under the home. */
export function displaySkillPath(path: string, home: string): string {
  const resolved = resolve(path)
  const homeResolved = resolve(home)
  if (resolved === homeResolved) return "~"
  if (resolved.startsWith(`${homeResolved}${sep}`)) return `~/${relative(homeResolved, resolved).split(sep).join("/")}`
  return resolved
}

export function resolveCreateDir(home: string, config: HermesSkillsConfig, env: Record<string, string | undefined>): string {
  if (config.createDir !== undefined && config.createDir !== "") {
    return expandSkillPath(config.createDir, home, env)
  }
  return join(home, "skills")
}

export function resolveExternalSkillDirs(
  home: string,
  config: HermesSkillsConfig,
  env: Record<string, string | undefined>,
  skipPaths: readonly string[] = [],
): string[] {
  const skipped = new Set(skipPaths.map((p) => resolve(p)))
  const seen = new Set<string>()
  const out: string[] = []
  for (const entry of config.externalDirs) {
    const resolved = expandSkillPath(entry, home, env)
    if (skipped.has(resolved) || seen.has(resolved)) continue
    let isDir = false
    try {
      isDir = statSync(resolved).isDirectory()
    } catch {
      isDir = false
    }
    if (!isDir) continue
    seen.add(resolved)
    out.push(resolved)
  }
  return out
}

function isDirectory(path: string): boolean {
  try {
    return statSync(path).isDirectory()
  } catch {
    return false
  }
}

function nearestGitRoot(projectDir: string, home: string): string | undefined {
  let current = resolve(projectDir)
  const homeResolved = resolve(home)
  for (;;) {
    if (current === homeResolved) return undefined
    if (existsSync(join(current, ".git"))) return current
    const parent = resolve(current, "..")
    if (parent === current) return undefined
    current = parent
  }
}

/**
 * Project roots (K02): nearest `.git` ancestor (the home itself is
 * excluded), `.hermes/skills` or `.agents/skills`, included only when
 * the git root is in skills.trusted_project_dirs and project
 * discovery is not disabled.
 */
export function findProjectSkillRoots(input: {
  projectDir: string
  home: string
  config: HermesSkillsConfig
  env?: Record<string, string | undefined>
}): HermesSkillRoot[] {
  const env = input.env ?? process.env
  if (!input.config.projectDiscovery) return []
  const gitRoot = nearestGitRoot(input.projectDir, input.home)
  if (gitRoot === undefined) return []
  const trusted = new Set(input.config.trustedProjectDirs.map((d) => expandSkillPath(d, input.home, env)))
  if (!trusted.has(resolve(gitRoot))) return []
  const roots: HermesSkillRoot[] = []
  for (const rel of [join(".hermes", "skills"), join(".agents", "skills")]) {
    const path = join(gitRoot, rel)
    if (isDirectory(path)) roots.push({ path, kind: "trusted-project", tier: SKILL_ROOT_TIERS["trusted-project"] })
  }
  return roots
}

export function resolveSkillRoots(input: {
  home: string
  projectDir: string
  config: HermesSkillsConfig
  env?: Record<string, string | undefined>
  explicitRoots?: HermesSkillRoot[]
}): HermesSkillRoot[] {
  if (input.explicitRoots !== undefined) return input.explicitRoots
  const env = input.env ?? process.env
  const roots: HermesSkillRoot[] = []
  roots.push(...findProjectSkillRoots({ projectDir: input.projectDir, home: input.home, config: input.config, env }))
  const seen = new Set(roots.map((r) => resolve(r.path)))
  const local = join(input.home, "skills")
  roots.push({ path: local, kind: "local", tier: SKILL_ROOT_TIERS.local })
  seen.add(resolve(local))
  const createDir = resolveCreateDir(input.home, input.config, env)
  if (!seen.has(resolve(createDir))) {
    roots.push({ path: createDir, kind: "create", tier: SKILL_ROOT_TIERS.create })
    seen.add(resolve(createDir))
  }
  for (const ext of resolveExternalSkillDirs(input.home, input.config, env, [...seen])) {
    roots.push({ path: ext, kind: "external", tier: SKILL_ROOT_TIERS.external })
    seen.add(resolve(ext))
  }
  return roots
}

// ---------------------------------------------------------------------------
// Bounded YAML-subset frontmatter parser (K03/K04)
// ---------------------------------------------------------------------------

interface YamlLine {
  indent: number
  text: string
}

const KEY_RE = /^("(?:[^"\\]|\\.)*"|'(?:[^']*)'|[A-Za-z0-9_.\-]+)\s*:(?:\s+(.*))?$/

function unquoteKey(key: string): string {
  const trimmed = key.trim()
  if (trimmed.startsWith('"')) {
    try {
      const parsed: unknown = JSON.parse(trimmed)
      return typeof parsed === "string" ? parsed : trimmed.slice(1, -1)
    } catch {
      return trimmed.slice(1, -1)
    }
  }
  if (trimmed.startsWith("'") && trimmed.endsWith("'")) return trimmed.slice(1, -1).replace(/''/g, "'")
  return trimmed
}

function stripPlainComment(value: string): string {
  const idx = value.indexOf(" #")
  return idx === -1 ? value : value.slice(0, idx)
}

function splitFlowItems(inner: string): string[] {
  const parts: string[] = []
  let depth = 0
  let quote: string | undefined
  let start = 0
  for (let i = 0; i < inner.length; i++) {
    const ch = inner[i]!
    if (quote !== undefined) {
      if (ch === "\\" && quote === '"') i++
      else if (ch === quote) quote = undefined
      continue
    }
    if (ch === '"' || ch === "'") quote = ch
    else if (ch === "[" || ch === "{") depth++
    else if (ch === "]" || ch === "}") depth--
    else if (ch === "," && depth === 0) {
      parts.push(inner.slice(start, i).trim())
      start = i + 1
    }
  }
  const tail = inner.slice(start).trim()
  if (tail !== "" || parts.length > 0) parts.push(tail)
  return parts.filter((p) => p !== "")
}

function parseFlowOrScalar(raw: string): unknown {
  let value = raw.trim()
  if (value.startsWith("[") && value.endsWith("]")) {
    const inner = value.slice(1, -1).trim()
    if (inner === "") return []
    return splitFlowItems(inner).map((item) => parseFlowOrScalar(item))
  }
  if (value.startsWith("{") && value.endsWith("}")) {
    const inner = value.slice(1, -1).trim()
    const obj: Record<string, unknown> = {}
    if (inner !== "") {
      for (const item of splitFlowItems(inner)) {
        const m = KEY_RE.exec(item)
        if (m === null) continue
        obj[unquoteKey(m[1]!)] = m[2] !== undefined ? parseFlowOrScalar(m[2]) : null
      }
    }
    return obj
  }
  if (value.startsWith('"')) {
    try {
      const parsed: unknown = JSON.parse(value)
      if (typeof parsed === "string") return parsed
    } catch {
      return value.slice(1, -1).replace(/\\n/g, "\n").replace(/\\t/g, "\t")
    }
    return value.slice(1, -1)
  }
  if (value.startsWith("'") && value.endsWith("'") && value.length >= 2) {
    return value.slice(1, -1).replace(/''/g, "'")
  }
  value = stripPlainComment(value).trim()
  const lower = value.toLowerCase()
  if (lower === "true") return true
  if (lower === "false") return false
  if (value === "null" || value === "~" || value === "") return null
  if (/^[+-]?\d+$/.test(value)) {
    const n = Number(value)
    return Number.isSafeInteger(n) ? n : value
  }
  if (/^[+-]?\d+\.\d+$/.test(value)) return Number(value)
  return value
}

function yamlLines(text: string): YamlLine[] {
  return text.split("\n").map((rawLine) => {
    const line = rawLine.replace(/\r$/, "")
    const indent = line.length - line.replace(/^ +/, "").length
    return { indent, text: line.slice(indent) }
  })
}

function nextMeaningful(lines: readonly YamlLine[], from: number): number {
  let i = from
  while (i < lines.length) {
    const text = lines[i]!.text.trim()
    if (text !== "" && !text.startsWith("#")) return i
    i++
  }
  return -1
}

function parseYamlNode(lines: YamlLine[], start: number, indent: number): [unknown, number] {
  const first = lines[start]!
  if (first.text === "-" || first.text.startsWith("- ")) return parseYamlSequence(lines, start, indent)
  if (KEY_RE.test(first.text)) return parseYamlMapping(lines, start, indent)
  return [parseFlowOrScalar(first.text), start + 1]
}

function parseYamlMapping(lines: YamlLine[], start: number, indent: number): [Record<string, unknown>, number] {
  const obj: Record<string, unknown> = {}
  let i = start
  for (;;) {
    const idx = nextMeaningful(lines, i)
    if (idx === -1) return [obj, lines.length]
    const line = lines[idx]!
    if (line.indent < indent) return [obj, idx]
    if (line.indent > indent) return [obj, idx]
    if (line.text === "-" || line.text.startsWith("- ")) return [obj, idx]
    const m = KEY_RE.exec(line.text)
    if (m === null) return [obj, idx]
    const key = unquoteKey(m[1]!)
    const rest = (m[2] ?? "").trim()
    if (rest === "") {
      const nestedIdx = nextMeaningful(lines, idx + 1)
      if (nestedIdx !== -1 && lines[nestedIdx]!.indent > indent) {
        const [value, next] = parseYamlNode(lines, nestedIdx, lines[nestedIdx]!.indent)
        obj[key] = value
        i = next
      } else {
        obj[key] = null
        i = idx + 1
      }
      continue
    }
    if (/^[|>][+-]?$/.test(rest)) {
      const folded = rest.startsWith(">")
      const collected: string[] = []
      let j = idx + 1
      while (j < lines.length) {
        const l = lines[j]!
        if (l.text.trim() !== "" && l.indent <= indent) break
        collected.push(" ".repeat(l.indent) + l.text)
        j++
      }
      while (collected.length > 0 && collected[collected.length - 1]!.trim() === "") collected.pop()
      const minIndent = collected.reduce((acc, c) => {
        const trimmed = c.replace(/^ +/, "")
        return trimmed === "" ? acc : Math.min(acc, c.length - trimmed.length)
      }, Number.POSITIVE_INFINITY)
      const body = collected.map((c) => (Number.isFinite(minIndent) ? c.slice(minIndent) : c.trim()))
      obj[key] = folded ? body.join(" ").trim() : body.join("\n")
      i = j
      continue
    }
    let value = parseFlowOrScalar(rest)
    i = idx + 1
    const contIdx = nextMeaningful(lines, i)
    if (
      typeof value === "string" &&
      contIdx !== -1 &&
      lines[contIdx]!.indent > indent &&
      !KEY_RE.test(lines[contIdx]!.text) &&
      lines[contIdx]!.text !== "-" &&
      !lines[contIdx]!.text.startsWith("- ")
    ) {
      value = `${value} ${lines[contIdx]!.text.trim()}`
      i = contIdx + 1
    }
    obj[key] = value
  }
}

function parseYamlSequence(lines: YamlLine[], start: number, indent: number): [unknown[], number] {
  const arr: unknown[] = []
  let i = start
  for (;;) {
    const idx = nextMeaningful(lines, i)
    if (idx === -1) return [arr, lines.length]
    const line = lines[idx]!
    if (line.indent !== indent) return [arr, idx]
    if (line.text !== "-" && !line.text.startsWith("- ")) return [arr, idx]
    const afterDashRaw = line.text === "-" ? "" : line.text.slice(2)
    const afterDash = afterDashRaw.trim()
    const contentIndent = indent + (line.text.length - afterDashRaw.length) + (afterDashRaw.length - afterDashRaw.trimStart().length)
    if (afterDash === "") {
      const nestedIdx = nextMeaningful(lines, idx + 1)
      if (nestedIdx !== -1 && lines[nestedIdx]!.indent > indent) {
        const [value, next] = parseYamlNode(lines, nestedIdx, lines[nestedIdx]!.indent)
        arr.push(value)
        i = next
      } else {
        arr.push(null)
        i = idx + 1
      }
      continue
    }
    if (KEY_RE.test(afterDash)) {
      lines[idx] = { indent: contentIndent, text: afterDash }
      const [value, next] = parseYamlMapping(lines, idx, contentIndent)
      arr.push(value)
      i = next
      continue
    }
    arr.push(parseFlowOrScalar(afterDash))
    i = idx + 1
  }
}

/** Parses the bounded YAML subset observed in Hermes frontmatter (K03). */
export function parseYamlSubset(text: string): unknown {
  const lines = yamlLines(text)
  const first = nextMeaningful(lines, 0)
  if (first === -1) return null
  const [value] = parseYamlNode(lines, first, lines[first]!.indent)
  return value
}

export interface ParsedFrontmatter {
  frontmatter: Record<string, unknown>
  body: string
  hasFrontmatter: boolean
}

/** BOM strip + `---` delimited frontmatter (K03). No delimiters -> empty mapping, whole text is body. */
export function parseFrontmatter(content: string): ParsedFrontmatter {
  const text = content.startsWith("\uFEFF") ? content.slice(1) : content
  const lines = text.split("\n")
  if (lines.length === 0 || lines[0]!.replace(/\r$/, "").trim() !== "---") {
    return { frontmatter: {}, body: text, hasFrontmatter: false }
  }
  for (let i = 1; i < lines.length; i++) {
    if (lines[i]!.replace(/\r$/, "").trim() === "---") {
      const fmText = lines.slice(1, i).join("\n")
      const parsed = parseYamlSubset(fmText)
      return {
        frontmatter: isRecord(parsed) ? parsed : {},
        body: lines.slice(i + 1).join("\n"),
        hasFrontmatter: true,
      }
    }
  }
  return { frontmatter: {}, body: text, hasFrontmatter: false }
}

function digPath(obj: Record<string, unknown>, path: readonly string[]): unknown {
  let current: unknown = obj
  for (const key of path) {
    if (!isRecord(current)) return undefined
    current = current[key]
  }
  return current
}

function asString(value: unknown): string | undefined {
  if (typeof value === "string") return value
  if (typeof value === "number" || typeof value === "boolean") return String(value)
  return undefined
}

function normalizeRequiredEnvVars(value: unknown): HermesRequiredEnvVar[] {
  const out: HermesRequiredEnvVar[] = []
  if (!Array.isArray(value)) return out
  for (const item of value) {
    if (typeof item === "string" && item !== "") {
      out.push({ name: item })
    } else if (isRecord(item) && typeof item["name"] === "string" && item["name"] !== "") {
      out.push({
        name: item["name"],
        ...(typeof item["prompt"] === "string" ? { prompt: item["prompt"] } : {}),
        ...(typeof item["help"] === "string" ? { help: item["help"] } : {}),
        ...(typeof item["required_for"] === "string" ? { required_for: item["required_for"] } : {}),
        ...(typeof item["optional"] === "boolean" ? { optional: item["optional"] } : {}),
      })
    }
  }
  return out
}

export interface NormalizedSkillFrontmatter {
  name?: string
  displayName: string
  description: string
  version?: string
  author?: string
  license?: string
  platforms: string[]
  tags: string[]
  relatedSkills: string[]
  category?: string
  config?: unknown
  environments: string[]
  requiresApps: string[]
  requiredEnvironmentVariables: HermesRequiredEnvVar[]
  requiredCommands: string[]
  compatibility?: string
}

/**
 * Normalized skill frontmatter (K03/K04). agentskills.io read sites:
 * metadata.hermes.tags/related_skills win over top-level; category
 * mirrors metadata.hermes.category then top-level; compatibility is a
 * straight passthrough (surfaced again in the skill_view result).
 */
export function normalizeSkillFrontmatter(frontmatter: Record<string, unknown>): NormalizedSkillFrontmatter {
  const hermesMeta = digPath(frontmatter, ["metadata", "hermes"])
  const meta = isRecord(hermesMeta) ? hermesMeta : {}
  const name = asString(frontmatter["name"])
  const depList = digPath(frontmatter, ["prerequisites", "commands"])
  return {
    ...(name !== undefined ? { name } : {}),
    displayName: name !== undefined ? [...name].slice(0, SKILL_NAME_DISPLAY_MAX).join("") : "",
    description: asString(frontmatter["description"]) ?? "",
    ...(asString(frontmatter["version"]) !== undefined ? { version: asString(frontmatter["version"]) } : {}),
    ...(asString(frontmatter["author"]) !== undefined ? { author: asString(frontmatter["author"]) } : {}),
    ...(asString(frontmatter["license"]) !== undefined ? { license: asString(frontmatter["license"]) } : {}),
    platforms: stringList(frontmatter["platforms"]),
    tags: stringList(meta["tags"]).length > 0 ? stringList(meta["tags"]) : stringList(frontmatter["tags"]),
    relatedSkills:
      stringList(meta["related_skills"]).length > 0 ? stringList(meta["related_skills"]) : stringList(frontmatter["related_skills"]),
    category: asString(meta["category"]) ?? asString(frontmatter["category"]),
    ...(meta["config"] !== undefined ? { config: meta["config"] } : {}),
    environments: stringList(frontmatter["environments"]).length > 0 ? stringList(frontmatter["environments"]) : stringList(meta["environments"]),
    requiresApps: stringList(frontmatter["requires_apps"]).length > 0 ? stringList(frontmatter["requires_apps"]) : stringList(meta["requires_apps"]),
    requiredEnvironmentVariables: normalizeRequiredEnvVars(frontmatter["required_environment_variables"]),
    requiredCommands: stringList(frontmatter["required_commands"]).length > 0 ? stringList(frontmatter["required_commands"]) : stringList(depList),
    ...(asString(frontmatter["compatibility"]) !== undefined ? { compatibility: asString(frontmatter["compatibility"]) } : {}),
  }
}

// ---------------------------------------------------------------------------
// Small bounded LRU (K05 prompt snapshot + per-root caches)
// ---------------------------------------------------------------------------

export class HermesBoundedLru<K, V> {
  private readonly map = new Map<K, V>()
  constructor(private readonly max: number) {}
  get(key: K): V | undefined {
    const value = this.map.get(key)
    if (value !== undefined) {
      this.map.delete(key)
      this.map.set(key, value)
    }
    return value
  }
  set(key: K, value: V): void {
    if (this.map.has(key)) this.map.delete(key)
    this.map.set(key, value)
    while (this.map.size > this.max) {
      const oldest = this.map.keys().next().value as K | undefined
      if (oldest === undefined) break
      this.map.delete(oldest)
    }
  }
  has(key: K): boolean {
    return this.map.has(key)
  }
  get size(): number {
    return this.map.size
  }
  clear(): void {
    this.map.clear()
  }
}

// ---------------------------------------------------------------------------
// Discovery walk (K01/K02) + signature (K05)
// ---------------------------------------------------------------------------

interface RawDiscovered {
  entry: HermesSkillEntry
  contentHash: string
}

function sha256Hex(data: string | Buffer): string {
  return createHash("sha256").update(data).digest("hex")
}

function entryFromFile(input: {
  root: HermesSkillRoot
  filePath: string
  dir: string
  loadName: string
  source: "file" | "flat"
  bytes: Buffer
  frontmatter: Record<string, unknown>
  disabledSet: ReadonlySet<string>
  platform: string
}): HermesSkillEntry {
  const normalized = normalizeSkillFrontmatter(input.frontmatter)
  const declaredName = normalized.name !== undefined && normalized.name !== "" ? normalized.name : input.loadName.split("/").pop() ?? input.loadName
  const category = normalized.category ?? (input.loadName.includes("/") ? input.loadName.split("/")[0] : undefined)
  const platforms = normalized.platforms.map((p) => normalizeHermesPlatform(p))
  return {
    name: declaredName,
    displayName: normalized.displayName !== "" ? normalized.displayName : [...declaredName].slice(0, SKILL_NAME_DISPLAY_MAX).join(""),
    loadName: input.loadName,
    description: normalized.description,
    ...(category !== undefined ? { category } : {}),
    ...(normalized.version !== undefined ? { version: normalized.version } : {}),
    ...(normalized.author !== undefined ? { author: normalized.author } : {}),
    ...(normalized.license !== undefined ? { license: normalized.license } : {}),
    platforms,
    tags: normalized.tags,
    relatedSkills: normalized.relatedSkills,
    ...(normalized.config !== undefined ? { config: normalized.config } : {}),
    environments: normalized.environments,
    requiresApps: normalized.requiresApps,
    requiredEnvironmentVariables: normalized.requiredEnvironmentVariables,
    requiredCommands: normalized.requiredCommands,
    ...(normalized.compatibility !== undefined ? { compatibility: normalized.compatibility } : {}),
    frontmatter: input.frontmatter,
    path: input.filePath,
    dir: input.dir,
    rootPath: input.root.path,
    rootKind: input.root.kind,
    tier: input.root.tier,
    source: input.source,
    hash: sha256Hex(input.bytes),
    sizeBytes: input.bytes.byteLength,
    project: input.root.kind === "trusted-project",
    state: "winner",
    disabled: !ESSENTIAL_SKILLS.has(declaredName) && (input.disabledSet.has(declaredName) || input.disabledSet.has(input.loadName)),
    platformGated: platforms.length > 0 && !platforms.includes(normalizeHermesPlatform(input.platform)),
  }
}

function statSignatureLine(path: string, relPosix: string): string {
  try {
    const st = statSync(path, { bigint: true })
    return `file ${relPosix}: ${st.mtimeNs}:${st.size}:${st.ino}:${st.ctimeNs}`
  } catch {
    return `file ${relPosix}: missing`
  }
}

export function skillRootSignature(rootPath: string): string {
  const lines: string[] = []
  const visited = new Set<string>()
  const walk = (dir: string, rel: string, depth: number): void => {
    let real = dir
    try {
      real = realpathSync(dir)
    } catch {
      return
    }
    if (visited.has(real)) return
    visited.add(real)
    let names: string[]
    try {
      names = readdirSync(dir).sort()
    } catch {
      return
    }
    lines.push(`dirs ${rel}: ${names.join(",")}`)
    const skillMd = names.find((n) => n === "SKILL.md") ?? names.find((n) => n.toLowerCase() === "skill.md")
    if (skillMd !== undefined) {
      lines.push(statSignatureLine(join(dir, skillMd), rel === "" ? skillMd : `${rel}/${skillMd}`))
      return
    }
    for (const name of names) {
      if (name.endsWith(".md") && !FLAT_EXCLUDED_BASENAMES.has(name)) {
        lines.push(statSignatureLine(join(dir, name), rel === "" ? name : `${rel}/${name}`))
      }
    }
    if (depth >= SKILL_DISCOVERY_MAX_DEPTH) return
    for (const name of names) {
      if (SKIPPED_DIR_NAMES.has(name) || name.startsWith(".")) continue
      const child = join(dir, name)
      let isDir = false
      try {
        isDir = statSync(child).isDirectory()
      } catch {
        isDir = false
      }
      if (isDir) walk(child, rel === "" ? name : `${rel}/${name}`, depth + 1)
    }
  }
  if (isDirectory(rootPath)) walk(rootPath, "", 0)
  lines.sort()
  return sha256Hex(lines.join("\n"))
}

function discoverRootRows(
  root: HermesSkillRoot,
  disabledSet: ReadonlySet<string>,
  platform: string,
  memo: Map<string, { parser: string; parsed: NormalizedSkillFrontmatter & { frontmatter: Record<string, unknown> } }>,
): RawDiscovered[] {
  const rows: RawDiscovered[] = []
  if (!isDirectory(root.path)) return rows
  const visited = new Set<string>()
  const readSkill = (filePath: string, dir: string, loadName: string, source: "file" | "flat"): void => {
    let bytes: Buffer
    try {
      bytes = readFileSync(filePath)
    } catch {
      return
    }
    const contentHash = sha256Hex(bytes)
    let parsed = memo.get(contentHash)
    if (parsed === undefined || parsed.parser !== PARSER_IDENTITY) {
      const text = bytes.toString("utf8")
      const { frontmatter } = parseFrontmatter(text)
      const normalized = normalizeSkillFrontmatter(frontmatter)
      parsed = { parser: PARSER_IDENTITY, parsed: { ...normalized, frontmatter } }
      if (bytes.byteLength <= SKILL_PARSE_MEMO_MAX_BYTES) {
        if (memo.size >= SKILL_PARSE_MEMO_MAX) {
          const oldest = memo.keys().next().value as string | undefined
          if (oldest !== undefined) memo.delete(oldest)
        }
        memo.set(contentHash, parsed)
      }
    }
    const { frontmatter } = parsed.parsed
    rows.push({
      contentHash,
      entry: entryFromFile({ root, filePath, dir, loadName, source, bytes, frontmatter, disabledSet, platform }),
    })
  }
  const walk = (dir: string, rel: string, depth: number): void => {
    let real = dir
    try {
      real = realpathSync(dir)
    } catch {
      return
    }
    if (visited.has(real)) return
    visited.add(real)
    let names: string[]
    try {
      names = readdirSync(dir).sort()
    } catch {
      return
    }
    const skillMd = names.find((n) => n === "SKILL.md") ?? names.find((n) => n.toLowerCase() === "skill.md")
    if (skillMd !== undefined) {
      const loadName = rel === "" ? basename(dir) : rel
      readSkill(join(dir, skillMd), dir, loadName, "file")
      return
    }
    for (const name of names) {
      if (name.endsWith(".md") && !FLAT_EXCLUDED_BASENAMES.has(name)) {
        const loadName = rel === "" ? name.slice(0, -3) : `${rel}/${name.slice(0, -3)}`
        readSkill(join(dir, name), dir, loadName, "flat")
      }
    }
    if (depth >= SKILL_DISCOVERY_MAX_DEPTH) return
    for (const name of names) {
      if (SKIPPED_DIR_NAMES.has(name) || name.startsWith(".")) continue
      const child = join(dir, name)
      let isDir = false
      try {
        isDir = statSync(child).isDirectory()
      } catch {
        isDir = false
      }
      if (isDir) walk(child, rel === "" ? name : `${rel}/${name}`, depth + 1)
    }
  }
  walk(root.path, "", 0)
  return rows
}

function walkSupportFiles(skillDir: string): string[] {
  const out: string[] = []
  for (const sub of SKILL_SUPPORT_DIRS) {
    const base = join(skillDir, sub)
    if (!isDirectory(base)) continue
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
        let st
        try {
          st = lstatSync(child)
        } catch {
          continue
        }
        if (st.isDirectory()) walk(child, childRel)
        else if (st.isFile()) out.push(childRel)
      }
    }
    walk(base, sub)
  }
  return out.sort()
}

// ---------------------------------------------------------------------------
// Prompt rendering (K06)
// ---------------------------------------------------------------------------

export interface RenderSkillsPromptOptions {
  descLimit?: number
  compactCategories?: readonly string[]
  oneshot?: boolean
  entries?: readonly HermesSkillEntry[]
}

export function clipSkillDescription(description: string, limit: number): string {
  const single = description.replace(/\s+/g, " ").trim()
  return single.length <= limit ? single : single.slice(0, limit)
}

/**
 * `<available_skills>` rendering (K06): grouped by category under
 * load_name, descriptions clipped to the index width, `[project]`
 * prefix for trusted-project skills, compact categories demoted to
 * names-only rows (never hidden), and a rename note for same-name
 * copies that cannot load by bare name. Oneshot gets the terse
 * names-only variant.
 */
export function renderSkillsPromptIndex(entries: readonly HermesSkillEntry[], opts: RenderSkillsPromptOptions = {}): string {
  const usable = entries.filter((e) => e.state === "winner" || e.state === "ambiguous")
  if (usable.length === 0) {
    const ambiguous = entries.filter((e) => e.state === "ambiguous")
    if (ambiguous.length === 0) return ""
  }
  const descLimit = Math.min(
    MAX_SKILL_INDEX_DESC_LIMIT,
    opts.descLimit !== undefined && opts.descLimit > 0 ? Math.floor(opts.descLimit) : DEFAULT_SKILL_INDEX_DESC_LIMIT,
  )
  const compact = new Set(opts.compactCategories ?? [])
  const labelOf = (e: HermesSkillEntry): string => (e.project ? `[project] ${e.loadName}` : e.loadName)
  if (opts.oneshot === true) {
    const lines = [...usable].sort((a, b) => (a.loadName < b.loadName ? -1 : a.loadName > b.loadName ? 1 : 0)).map((e) => `- ${labelOf(e)}`)
    return ["<available_skills>", ...lines, "</available_skills>"].join("\n")
  }
  const byCategory = new Map<string, HermesSkillEntry[]>()
  for (const entry of usable) {
    const key = entry.category ?? ""
    const group = byCategory.get(key) ?? []
    group.push(entry)
    byCategory.set(key, group)
  }
  const lines: string[] = ["<available_skills>"]
  const seenLoadNames = new Set<string>()
  const renameNotes: string[] = []
  for (const category of [...byCategory.keys()].sort()) {
    const group = [...byCategory.get(category)!].sort((a, b) => (a.loadName < b.loadName ? -1 : a.loadName > b.loadName ? 1 : 0))
    if (category !== "") lines.push(`  <category name="${category}">`)
    for (const entry of group) {
      if (seenLoadNames.has(entry.loadName)) {
        renameNotes.push(
          `- ${entry.loadName}: duplicate of ${entry.name} at ${entry.path}; rename one copy to load it by name`,
        )
        continue
      }
      seenLoadNames.add(entry.loadName)
      const label = labelOf(entry)
      if (category !== "" && compact.has(category)) {
        lines.push(`    - ${label}`)
        continue
      }
      const desc = clipSkillDescription(entry.description, descLimit)
      lines.push(desc !== "" ? `    - ${label}: ${desc}` : `    - ${label}`)
      if (entry.state === "ambiguous") {
        renameNotes.push(
          `- ${entry.loadName}: name '${entry.name}' also exists at ${(entry.ambiguousWith ?? []).join(", ")}; load by exact path or rename one copy`,
        )
      }
    }
    if (category !== "") lines.push("  </category>")
  }
  if (renameNotes.length > 0) {
    lines.push(...renameNotes)
  }
  lines.push("</available_skills>")
  return lines.join("\n")
}

// ---------------------------------------------------------------------------
// Service (K01-K11, V09)
// ---------------------------------------------------------------------------

export type HermesProjectGuardVerdict = { verdict: "safe" | "dangerous" | string; findings?: string[] }
export type HermesProjectGuard = (input: { path: string; content: string }) => Promise<HermesProjectGuardVerdict> | HermesProjectGuardVerdict

export interface HermesSkillsIndexDeps {
  home?: string
  projectDir?: string
  config?: unknown
  explicitRoots?: HermesSkillRoot[]
  platform?: string
  now?: () => number
  env?: Record<string, string | undefined>
  projectGuard?: HermesProjectGuard
  environmentProbes?: Readonly<Record<string, () => boolean>>
  appAvailable?: (app: string) => boolean | undefined
  commandExists?: (command: string) => boolean | undefined
  usageSink?: (event: { kind: "view" | "use"; name: string; loadName: string; path: string; sessionID?: string }) => void | Promise<void>
  gatewayGuidesProvider?: () => Promise<readonly HermesGatewayGuideRow[]> | readonly HermesGatewayGuideRow[]
  gatewayView?: (slug: string, filePath?: string) => Promise<unknown>
  pluginSkills?: readonly HermesPluginSkillInput[]
  onProviderChange?: (handler: (event: { provider: string }) => void) => void
  services?: () => Map<string, unknown>
  promptSnapshotDir?: string
}

export interface HermesPluginSkillInput {
  plugin: string
  name: string
  description?: string
  category?: string
  content?: string
  path?: string
  origin?: string
  provider?: string
  platforms?: string[]
  disabled?: boolean
}

export interface HermesGatewayGuideRow {
  slug: string
  name?: string
  description?: string
  category?: string
  content?: string
  version?: string
}

export interface HermesSkillsCatalog {
  entries: HermesSkillEntry[]
  shadowed: HermesSkillEntry[]
  ambiguousEntries: HermesSkillEntry[]
  quarantined: HermesSkillEntry[]
  pluginEntries: HermesSkillEntry[]
  gatewayEntries: HermesSkillEntry[]
  warnings: string[]
  signature: string
  builtAtMs: number
}

export interface HermesSkillsIndexService {
  list(args?: Record<string, unknown>): Promise<unknown>
  view(args: Record<string, unknown>): Promise<unknown>
  execute(args: Record<string, unknown>): Promise<unknown>
  index(): Promise<HermesSkillsCatalog>
  catalog(): Promise<HermesSkillsCatalog>
  promptEntries(): Promise<Array<{ name: string; description?: string; category?: string }>>
  renderPromptIndex(opts?: RenderSkillsPromptOptions): Promise<string>
  renderForW4(): Promise<string>
  roots(): HermesSkillRoot[]
  registerPluginSkill(input: HermesPluginSkillInput): HermesSkillEntry
  unregisterPluginSkill(plugin: string, name: string): boolean
  pruneMemoryProviderSkills(activeProvider: string): string[]
  handleProviderChange(event: { provider: string }): string[]
  setGatewayGuides(rows: readonly HermesGatewayGuideRow[]): void
  clearViewDedup(sessionKey?: string): void
  onCompression(sessionKey?: string): void
  viewedInSession(sessionKey: string, nameOrLoadName: string): boolean
  invalidateCache(): void
  cacheStats(): { builds: number; hits: number; signatureChecks: number; parseMemoSize: number; rootCacheSize: number }
  shadowWarningsEmitted(): number
  findByName(nameOrLoadName: string): Promise<HermesSkillEntry | undefined>
  findAllByName(name: string): Promise<HermesSkillEntry[]>
  config(): HermesSkillsConfig
}

function defaultEnvironmentProbes(home: string, env: Record<string, string | undefined>): Record<string, () => boolean> {
  return {
    kanban: () => env["HERMES_KANBAN"] === "1" || existsSync(join(home, "kanban")),
    docker: () => env["DOCKER_HOST"] !== undefined || existsSync("/var/run/docker.sock"),
    s6: () => Object.keys(env).some((k) => k.startsWith("S6_")) || existsSync("/run/s6"),
  }
}

function refusal(code: string, message: string, extra: Record<string, unknown> = {}): Record<string, unknown> {
  return { ok: false, code, error: `${code}: ${message}`, ...extra }
}

function firstString(args: Record<string, unknown>, keys: readonly string[]): string | undefined {
  for (const key of keys) {
    const value = args[key]
    if (typeof value === "string" && value !== "") return value
  }
  return undefined
}

export function createHermesSkillsIndexService(deps: HermesSkillsIndexDeps = {}): HermesSkillsIndexService {
  const home = deps.home ?? ""
  const config = normalizeHermesSkillsConfig(deps.config ?? {})
  const env = deps.env ?? process.env
  const platform = normalizeHermesPlatform(deps.platform ?? env["HERMES_PLATFORM"] ?? process.platform)
  const clock = deps.now ?? (() => Date.now())
  const projectDir = deps.projectDir ?? process.cwd()
  const roots = resolveSkillRoots({ home, projectDir, config, env, explicitRoots: deps.explicitRoots })
  const rootPathsResolved = roots.map((r) => resolve(r.path))
  const probes: Record<string, () => boolean> = { ...defaultEnvironmentProbes(home, env), ...(deps.environmentProbes ?? {}) }
  const scanCacheDir = join(home, "cache", "project_skill_scans")
  const promptSnapshotDir = deps.promptSnapshotDir ?? join(home, "cache")

  const disabledSet = new Set<string>([...config.disabled, ...(config.platformDisabled[platform] ?? [])])
  const parseMemo = new Map<string, { parser: string; parsed: NormalizedSkillFrontmatter & { frontmatter: Record<string, unknown> } }>()
  const rootCache = new HermesBoundedLru<string, { signature: string; rows: RawDiscovered[] }>(SKILL_ROOT_CACHE_MAX)
  const promptLru = new HermesBoundedLru<string, string>(SKILL_PROMPT_SNAPSHOT_LRU_MAX)
  let catalogCache: { key: string; signature: string; builtAtMs: number; catalog: HermesSkillsCatalog } | undefined
  let builds = 0
  let hits = 0
  let signatureChecks = 0
  const warnedPairs = new Set<string>()
  let shadowWarnings = 0
  const pluginSkills = new Map<string, HermesSkillEntry>()
  let gatewayRows: HermesGatewayGuideRow[] = []
  const viewedBySession = new Map<string, Set<string>>()

  const cacheKey = (): string =>
    sha256Hex(JSON.stringify({ roots: roots.map((r) => `${r.kind}:${resolve(r.path)}`), disabled: [...disabledSet].sort(), platform, createDir: config.createDir ?? "" }))

  const catalogSignature = (): string => sha256Hex(roots.map((r) => `${r.kind}:${resolve(r.path)}:${skillRootSignature(r.path)}`).join("\n"))

  const runProjectGuard = async (entry: HermesSkillEntry, content: string): Promise<{ quarantined: boolean; findings: string[]; reason: string }> => {
    const guard: HermesProjectGuard =
      deps.projectGuard ??
      ((input) => {
        const findings = scanForThreats(input.content)
        return findings.length > 0 ? { verdict: "dangerous", findings } : { verdict: "safe", findings: [] }
      })
    const cacheFile = join(scanCacheDir, `${sha256Hex(`${resolve(entry.path)}:${entry.hash}`)}.json`)
    try {
      const cached = JSON.parse(readFileSync(cacheFile, "utf8")) as { verdict?: string; findings?: string[] }
      if (Array.isArray(cached.findings)) {
        return { quarantined: cached.verdict === "dangerous", findings: cached.findings, reason: "cache" }
      }
    } catch {
      // No cached verdict: scan now.
    }
    try {
      const verdict = await guard({ path: entry.path, content })
      const findings = Array.isArray(verdict.findings) ? verdict.findings : []
      const dangerous = verdict.verdict !== "safe"
      try {
        mkdirSync(scanCacheDir, { recursive: true })
        const tmp = `${cacheFile}.tmp-${process.pid}`
        writeFileSync(tmp, JSON.stringify({ verdict: dangerous ? "dangerous" : "safe", findings, path: entry.path, hash: entry.hash }))
        renameSync(tmp, cacheFile)
      } catch {
        // Cache write is best-effort; the verdict still applies in-memory.
      }
      return { quarantined: dangerous, findings, reason: dangerous ? "guard-dangerous" : "guard-safe" }
    } catch (err) {
      return { quarantined: true, findings: [`scanner-crash:${err instanceof Error ? err.message : String(err)}`], reason: "scanner-crash" }
    }
  }

  const pluginEntry = (input: HermesPluginSkillInput): HermesSkillEntry => {
    const loadName = `${input.plugin}:${input.name}`
    const entry: HermesSkillEntry = {
      name: input.name,
      displayName: [...input.name].slice(0, SKILL_NAME_DISPLAY_MAX).join(""),
      loadName,
      description: input.description ?? "",
      ...(input.category !== undefined ? { category: input.category } : {}),
      platforms: (input.platforms ?? []).map((p) => normalizeHermesPlatform(p)),
      tags: [],
      relatedSkills: [],
      environments: [],
      requiresApps: [],
      requiredEnvironmentVariables: [],
      requiredCommands: [],
      frontmatter: {},
      path: input.path ?? "",
      dir: input.path !== undefined ? dirname(input.path) : "",
      rootPath: "",
      rootKind: "plugin",
      tier: 99,
      source: "plugin",
      hash: sha256Hex(input.content ?? input.path ?? loadName),
      sizeBytes: (input.content ?? "").length,
      project: false,
      state: "winner",
      plugin: input.plugin,
      ...(input.provider !== undefined ? { provider: input.provider } : {}),
      ...(input.origin !== undefined ? { origin: input.origin } : {}),
      ...(input.content !== undefined ? { content: input.content } : {}),
      disabled: input.disabled === true || disabledSet.has(input.name) || disabledSet.has(loadName),
      platformGated: (input.platforms ?? []).length > 0 && !(input.platforms ?? []).map((p) => normalizeHermesPlatform(p)).includes(platform),
    }
    if (ESSENTIAL_SKILLS.has(input.name)) entry.disabled = false
    return entry
  }
  for (const input of deps.pluginSkills ?? []) {
    const entry = pluginEntry(input)
    pluginSkills.set(entry.loadName, entry)
  }

  const pruneMemoryProvider = (activeProvider: string): string[] => {
    const pruned: string[] = []
    for (const [loadName, entry] of [...pluginSkills.entries()]) {
      const isMemoryProviderSkill = entry.origin === "memory-provider" || entry.provider !== undefined
      if (isMemoryProviderSkill && entry.provider !== activeProvider) {
        pluginSkills.delete(loadName)
        pruned.push(loadName)
      }
    }
    return pruned.sort()
  }
  if (deps.onProviderChange !== undefined) {
    try {
      deps.onProviderChange((event) => {
        pruneMemoryProvider(event.provider)
      })
    } catch {
      // Provider-change hook registration failure must not break the index.
    }
  }

  const envGated = (entry: HermesSkillEntry): boolean => {
    for (const tag of entry.environments) {
      const probe = probes[tag]
      if (probe === undefined) continue
      let ok = false
      try {
        ok = probe() === true
      } catch {
        ok = false
      }
      if (!ok) return true
    }
    return false
  }

  const appGated = (entry: HermesSkillEntry): boolean => {
    if (entry.requiresApps.length === 0) return false
    if (deps.appAvailable === undefined) return true
    return entry.requiresApps.some((app) => deps.appAvailable!(app) !== true)
  }

  const isOfferable = (entry: HermesSkillEntry): boolean =>
    entry.state === "winner" && !entry.disabled && !entry.platformGated && !envGated(entry) && !appGated(entry)

  const buildCatalog = async (signature: string): Promise<HermesSkillsCatalog> => {
    builds++
    const allRows: RawDiscovered[] = []
    for (const root of roots) {
      const rootKey = `${root.kind}:${resolve(root.path)}`
      const sig = skillRootSignature(root.path)
      const cached = rootCache.get(rootKey)
      if (cached !== undefined && cached.signature === sig) {
        allRows.push(...cached.rows)
        continue
      }
      const rows = discoverRootRows(root, disabledSet, platform, parseMemo)
      rootCache.set(rootKey, { signature: sig, rows })
      allRows.push(...rows)
    }
    const entries: HermesSkillEntry[] = allRows.map((r) => r.entry)
    const quarantined: HermesSkillEntry[] = []
    const live: HermesSkillEntry[] = []
    for (const entry of entries) {
      if (entry.project) {
        let content = ""
        try {
          content = readFileSync(entry.path, "utf8")
        } catch {
          content = ""
        }
        const verdict = await runProjectGuard(entry, content)
        if (verdict.quarantined) {
          entry.state = "quarantined"
          quarantined.push(entry)
          continue
        }
      }
      live.push(entry)
    }
    const byName = new Map<string, HermesSkillEntry[]>()
    for (const entry of live) {
      const group = byName.get(entry.name) ?? []
      group.push(entry)
      byName.set(entry.name, group)
    }
    const winners: HermesSkillEntry[] = []
    const shadowed: HermesSkillEntry[] = []
    const ambiguousEntries: HermesSkillEntry[] = []
    const warnings: string[] = []
    const depthOf = (e: HermesSkillEntry): number => e.loadName.split("/").length
    const sourceRank = (e: HermesSkillEntry): number => (e.source === "file" ? 0 : e.source === "flat" ? 1 : 2)
    for (const group of byName.values()) {
      const sorted = [...group].sort(
        (a, b) => a.tier - b.tier || depthOf(a) - depthOf(b) || sourceRank(a) - sourceRank(b) || (a.loadName < b.loadName ? -1 : a.loadName > b.loadName ? 1 : 0),
      )
      const lowestTier = sorted[0]!.tier
      const lowest = sorted.filter((e) => e.tier === lowestTier)
      const distinctHashes = new Set(lowest.map((e) => e.hash))
      let winner: HermesSkillEntry | undefined
      if (distinctHashes.size === 1) {
        winner = lowest[0]!
        winner.state = "winner"
        winners.push(winner)
        for (const copy of lowest.slice(1)) {
          copy.state = "shadowed"
          copy.shadowedBy = winner.loadName
          shadowed.push(copy)
        }
      } else {
        const paths = lowest.map((e) => e.loadName)
        for (const copy of lowest) {
          copy.state = "ambiguous"
          copy.ambiguousWith = paths.filter((p) => p !== copy.loadName)
          ambiguousEntries.push(copy)
        }
      }
      for (const copy of sorted) {
        if (copy === winner) continue
        if (winner !== undefined && copy.tier > lowestTier) {
          copy.state = "shadowed"
          copy.shadowedBy = winner.loadName
          if (!shadowed.includes(copy)) shadowed.push(copy)
        } else if (winner === undefined && copy.tier > lowestTier) {
          copy.state = "shadowed"
          copy.shadowedBy = lowest.map((e) => e.loadName).join(",")
          if (!shadowed.includes(copy)) shadowed.push(copy)
        }
      }
    }
    for (const entry of shadowed) {
      const by = entry.shadowedBy ?? ""
      const winnerEntry = winners.find((w) => w.loadName === by)
      const winnerHash = winnerEntry?.hash ?? ""
      const pairing = `${by}@${winnerHash}->${entry.loadName}@${entry.hash}`
      if (!warnedPairs.has(pairing)) {
        warnedPairs.add(pairing)
        shadowWarnings++
      }
      const text = `skill '${entry.name}' at ${entry.loadName} is shadowed by ${by} (tier ${entry.tier}); hidden from list/index`
      if (!warnings.includes(text)) warnings.push(text)
    }
    const gatewayEntries: HermesSkillEntry[] = gatewayRows.map((row) => ({
      name: row.name ?? row.slug,
      displayName: [...(row.name ?? row.slug)].slice(0, SKILL_NAME_DISPLAY_MAX).join(""),
      loadName: `gateway:${row.slug}`,
      description: row.description ?? "",
      ...(row.category !== undefined ? { category: row.category } : {}),
      ...(row.version !== undefined ? { version: row.version } : {}),
      platforms: [],
      tags: [],
      relatedSkills: [],
      environments: [],
      requiresApps: [],
      requiredEnvironmentVariables: [],
      requiredCommands: [],
      frontmatter: {},
      path: "",
      dir: "",
      rootPath: "",
      rootKind: "gateway",
      tier: 98,
      source: "gateway",
      hash: sha256Hex(row.content ?? row.slug),
      sizeBytes: (row.content ?? "").length,
      project: false,
      state: "winner",
      slug: row.slug,
      ...(row.content !== undefined ? { content: row.content } : {}),
      disabled: disabledSet.has(row.slug) || disabledSet.has(`gateway:${row.slug}`),
      platformGated: false,
    }))
    return {
      entries: winners,
      shadowed,
      ambiguousEntries,
      quarantined,
      pluginEntries: [...pluginSkills.values()],
      gatewayEntries,
      warnings,
      signature,
      builtAtMs: clock(),
    }
  }

  const getCatalog = async (): Promise<HermesSkillsCatalog> => {
    const key = cacheKey()
    const nowMs = clock()
    if (catalogCache !== undefined && catalogCache.key === key && nowMs - catalogCache.builtAtMs < SKILL_INDEX_TTL_MS) {
      hits++
      return catalogCache.catalog
    }
    signatureChecks++
    const signature = catalogSignature()
    if (catalogCache !== undefined && catalogCache.key === key && catalogCache.signature === signature) {
      catalogCache.builtAtMs = nowMs
      hits++
      return catalogCache.catalog
    }
    const catalog = await buildCatalog(signature)
    catalogCache = { key, signature, builtAtMs: catalog.builtAtMs, catalog }
    return catalog
  }

  const fetchGatewayRows = async (): Promise<void> => {
    let rows: readonly HermesGatewayGuideRow[] | undefined
    if (deps.gatewayGuidesProvider !== undefined) {
      rows = await deps.gatewayGuidesProvider()
    } else {
      const hub = deps.services?.().get("hermes-skills-hub")
      if (isRecord(hub) && typeof hub["listGatewayGuides"] === "function") {
        const listed = (await (hub["listGatewayGuides"] as () => Promise<unknown>)()) as { guides?: HermesGatewayGuideRow[] }
        rows = listed.guides
      }
    }
    if (rows !== undefined) {
      const next = [...rows]
      if (JSON.stringify(next) !== JSON.stringify(gatewayRows)) {
        gatewayRows = next
        catalogCache = undefined
      }
    }
  }

  const sessionKeyOf = (args: Record<string, unknown>): string => firstString(args, ["sessionID", "session_id", "sessionKey"]) ?? "default"
  const isFork = (args: Record<string, unknown>): boolean =>
    args["origin"] === "background" || args["inFork"] === true || args["fork"] === true || args["background"] === true

  const mergedListEntries = async (catalog: HermesSkillsCatalog): Promise<HermesSkillEntry[]> => {
    const gatewayLoadNames = new Set(gatewayRows.map((r) => `gateway:${r.slug}`))
    const gatewayNames = new Set(gatewayRows.map((r) => r.name ?? r.slug))
    const gatewayEntries = catalog.gatewayEntries.filter((e) => !e.disabled)
    const fileEntries = catalog.entries.filter((e) => isOfferable(e) && !gatewayLoadNames.has(e.loadName) && !gatewayNames.has(e.name))
    const ambiguous = catalog.ambiguousEntries.filter((e) => !e.disabled && !e.platformGated)
    const plugins = catalog.pluginEntries.filter((e) => !e.disabled && !e.platformGated)
    return [...fileEntries, ...ambiguous, ...plugins, ...gatewayEntries]
  }

  const findEntry = async (nameOrLoadName: string): Promise<{ entry?: HermesSkillEntry; ambiguous?: HermesSkillEntry[]; catalog: HermesSkillsCatalog }> => {
    await fetchGatewayRows()
    const fresh = await getCatalog()
    const byLoad = (loadName: string): HermesSkillEntry | undefined =>
      fresh.entries.find((e) => e.loadName === loadName) ??
      fresh.ambiguousEntries.find((e) => e.loadName === loadName) ??
      fresh.pluginEntries.find((e) => e.loadName === loadName) ??
      fresh.gatewayEntries.find((e) => e.loadName === loadName)
    const direct = byLoad(nameOrLoadName)
    if (direct !== undefined) return { entry: direct, catalog: fresh }
    const byNameAmbiguous = fresh.ambiguousEntries.filter((e) => e.name === nameOrLoadName)
    if (byNameAmbiguous.length > 0) return { ambiguous: byNameAmbiguous, catalog: fresh }
    const winner = fresh.entries.find((e) => e.name === nameOrLoadName)
    if (winner !== undefined) return { entry: winner, catalog: fresh }
    const plugin = fresh.pluginEntries.find((e) => e.name === nameOrLoadName)
    if (plugin !== undefined) return { entry: plugin, catalog: fresh }
    const gateway = fresh.gatewayEntries.find((e) => e.name === nameOrLoadName || e.slug === nameOrLoadName)
    if (gateway !== undefined) return { entry: gateway, catalog: fresh }
    return { catalog: fresh }
  }

  const service: HermesSkillsIndexService = {
    async list(args: Record<string, unknown> = {}) {
      await fetchGatewayRows()
      const catalog = await getCatalog()
      const entries = await mergedListEntries(catalog)
      const categoryFilter = firstString(args, ["category"])
      const rows = entries
        .filter((e) => categoryFilter === undefined || e.category === categoryFilter)
        .map((e) => ({
          name: e.loadName,
          description: e.description,
          ...(e.category !== undefined ? { category: e.category } : { category: "" }),
          ...(e.state === "ambiguous" ? { ambiguous: true, declared_name: e.name } : {}),
        }))
        .sort((a, b) => {
          const ca = String(a.category ?? "")
          const cb = String(b.category ?? "")
          if (ca !== cb) return ca < cb ? -1 : 1
          return a.name < b.name ? -1 : a.name > b.name ? 1 : 0
        })
      return { ok: true, skills: rows, count: rows.length, warnings: catalog.warnings }
    },

    async view(args: Record<string, unknown>) {
      const name = firstString(args, ["name", "skill", "load_name"])
      if (name === undefined) return refusal("missing_argument", "skill_view requires a name")
      const filePath = firstString(args, ["file_path", "filePath"])
      if (name.startsWith("gateway:") && deps.gatewayView !== undefined) {
        const result = await deps.gatewayView(name.slice("gateway:".length), filePath)
        return result
      }
      const { entry, ambiguous } = await findEntry(name)
      if (ambiguous !== undefined && ambiguous.length > 0) {
        return refusal("ambiguous_skill", `skill name '${name}' is ambiguous; load by exact relative path instead of guessing`, {
          candidates: ambiguous.map((e) => e.loadName),
        })
      }
      if (entry === undefined) {
        return refusal("skill_not_found", `no skill named '${name}' in any skills root`, { name })
      }
      if (!ESSENTIAL_SKILLS.has(entry.name) && entry.disabled) {
        return refusal("skill_disabled", `skill '${entry.loadName}' is disabled by skills.disabled/platform_disabled`, { name: entry.loadName })
      }
      if (entry.platformGated) {
        return refusal("skill_platform_gated", `skill '${entry.loadName}' declares platforms [${entry.platforms.join(", ")}]; current platform is ${platform}`, {
          name: entry.loadName,
          platforms: entry.platforms,
        })
      }
      const sessionKey = sessionKeyOf(args)
      const fork = isFork(args)
      if (filePath === undefined || filePath === "SKILL.md") {
        const viewed = viewedBySession.get(sessionKey)
        if (!fork && viewed?.has(entry.loadName) === true) {
          return {
            ok: true,
            deduped: true,
            stub: true,
            name: entry.name,
            load_name: entry.loadName,
            message: "skill already loaded in this session; full content omitted (repeat-view dedup stub)",
          }
        }
        let content = entry.content ?? ""
        let body = content
        if (entry.source === "file" || entry.source === "flat") {
          try {
            content = readFileSync(entry.path, "utf8")
          } catch (err) {
            return refusal("skill_read_failed", `could not read ${entry.path}: ${err instanceof Error ? err.message : String(err)}`)
          }
          body = parseFrontmatter(content).body
        }
        const linkedFiles = entry.source === "file" ? walkSupportFiles(entry.dir) : []
        const envObj = deps.env ?? process.env
        const requiredNames = entry.requiredEnvironmentVariables.map((v) => v.name)
        const missingEnv = requiredNames.filter((n) => envObj[n] === undefined || envObj[n] === "")
        const presentEnv = requiredNames.filter((n) => !(envObj[n] === undefined || envObj[n] === ""))
        const warnings: string[] = []
        const findings = scanForThreats(content)
        if (findings.length > 0) warnings.push(`injection-pattern findings in skill content: ${findings.join(", ")}`)
        const underTrustedRoot =
          entry.rootKind === "plugin" ||
          entry.rootKind === "gateway" ||
          rootPathsResolved.some((root) => resolve(entry.path).startsWith(`${root}${sep}`) || resolve(entry.path) === root)
        if (!underTrustedRoot) warnings.push("skill loaded from outside a trusted skills root")
        if (!fork) {
          const set = viewedBySession.get(sessionKey) ?? new Set<string>()
          set.add(entry.loadName)
          viewedBySession.set(sessionKey, set)
        }
        if (deps.usageSink !== undefined) {
          await deps.usageSink({ kind: "view", name: entry.name, loadName: entry.loadName, path: entry.path, sessionID: sessionKey })
          await deps.usageSink({ kind: "use", name: entry.name, loadName: entry.loadName, path: entry.path, sessionID: sessionKey })
        }
        if (entry.source === "plugin") {
          const set = viewedBySession.get(sessionKey) ?? new Set<string>()
          set.add(entry.loadName)
          viewedBySession.set(sessionKey, set)
        }
        return {
          ok: true,
          name: entry.name,
          display_name: entry.displayName,
          load_name: entry.loadName,
          category: entry.category ?? "",
          description: entry.description,
          version: entry.version ?? null,
          ...(entry.compatibility !== undefined ? { compatibility: entry.compatibility } : {}),
          ...(entry.project ? { project: true } : {}),
          content,
          body,
          frontmatter: entry.frontmatter,
          tags: entry.tags,
          related_skills: entry.relatedSkills,
          linked_files: linkedFiles,
          readiness: {
            status: missingEnv.length === 0 ? "ready" : "missing_environment_variables",
            required_environment_variables: requiredNames,
            missing_environment_variables: missingEnv,
            present_environment_variables: presentEnv,
            required_commands: entry.requiredCommands,
            required_commands_status:
              deps.commandExists === undefined ? "unknown" : entry.requiredCommands.map((c) => `${c}:${deps.commandExists!(c) === true ? "present" : "missing"}`),
          },
          required_environment_variables: requiredNames,
          // Template/shell preprocessing is a documented no-op passthrough:
          // EOF-style templates are not expanded and shell blocks in skills
          // are never executed by the loader.
          preprocessing: { template: "passthrough-noop", shell: "passthrough-noop" },
          deps: (entry.frontmatter["deps"] as unknown) ?? null,
          warnings,
          path: entry.path,
        }
      }
      const relPosix = filePath.replace(/\\/g, "/")
      if (relPosix.startsWith("/") || relPosix.split("/").includes("..") || relPosix.includes("\0")) {
        return refusal("skill_file_traversal_refused", `file_path '${filePath}' escapes the skill directory`, { file_path: filePath })
      }
      const linked = entry.source === "file" ? walkSupportFiles(entry.dir) : []
      if (!linked.includes(relPosix)) {
        return refusal("skill_file_not_found", `linked file '${filePath}' is not in the skill's linked_files index`, {
          file_path: filePath,
          available_files: linked,
        })
      }
      const target = join(entry.dir, ...relPosix.split("/"))
      let realTarget = target
      let realDir = entry.dir
      try {
        realTarget = realpathSync(target)
        realDir = realpathSync(entry.dir)
      } catch {
        return refusal("skill_file_not_found", `linked file '${filePath}' could not be resolved`)
      }
      if (realTarget !== realDir && !realTarget.startsWith(`${realDir}${sep}`)) {
        return refusal("skill_file_traversal_refused", `file_path '${filePath}' resolves outside the skill directory`)
      }
      try {
        const fileContent = readFileSync(target, "utf8")
        return { ok: true, name: entry.name, load_name: entry.loadName, file_path: relPosix, content: fileContent }
      } catch (err) {
        return refusal("skill_file_read_failed", `could not read linked file '${filePath}': ${err instanceof Error ? err.message : String(err)}`)
      }
    },

    async execute(args: Record<string, unknown>) {
      if (firstString(args, ["name", "skill", "load_name"]) !== undefined) return service.view(args)
      return service.list(args)
    },

    async index() {
      await fetchGatewayRows()
      return getCatalog()
    },
    async catalog() {
      await fetchGatewayRows()
      return getCatalog()
    },

    async promptEntries() {
      await fetchGatewayRows()
      const catalog = await getCatalog()
      const entries = await mergedListEntries(catalog)
      return entries.map((e) => ({
        name: e.name,
        ...(e.description !== "" ? { description: e.description } : {}),
        ...(e.category !== undefined ? { category: e.category } : {}),
      }))
    },

    async renderPromptIndex(opts: RenderSkillsPromptOptions = {}) {
      await fetchGatewayRows()
      const fresh = await getCatalog()
      const entries = await mergedListEntries(fresh)
      const descLimit = opts.descLimit ?? config.indexDescLimit
      const keySource = `${fresh.signature}:${descLimit}:${(opts.compactCategories ?? config.compactCategories).join(",")}:${opts.oneshot === true}`
      const key = sha256Hex(keySource)
      const cached = promptLru.get(key)
      if (cached !== undefined) return cached
      const text = renderSkillsPromptIndex(entries, {
        descLimit,
        compactCategories: opts.compactCategories ?? config.compactCategories,
        oneshot: opts.oneshot,
      })
      promptLru.set(key, text)
      try {
        mkdirSync(promptSnapshotDir, { recursive: true })
        const snapPath = join(promptSnapshotDir, "skills-prompt-index.json")
        const tmp = `${snapPath}.tmp-${process.pid}`
        writeFileSync(tmp, JSON.stringify({ key, text, builtAtMs: clock() }))
        renameSync(tmp, snapPath)
      } catch {
        // Disk snapshot is best-effort; the in-memory LRU still serves.
      }
      return text
    },

    async renderForW4() {
      return renderHermesSkillsIndex(await this.promptEntries())
    },

    roots() {
      return roots
    },

    registerPluginSkill(input: HermesPluginSkillInput) {
      const entry = pluginEntry(input)
      pluginSkills.set(entry.loadName, entry)
      catalogCache = undefined
      return entry
    },

    unregisterPluginSkill(plugin: string, name: string) {
      const removed = pluginSkills.delete(`${plugin}:${name}`)
      if (removed) catalogCache = undefined
      return removed
    },

    pruneMemoryProviderSkills(activeProvider: string) {
      const pruned = pruneMemoryProvider(activeProvider)
      if (pruned.length > 0) catalogCache = undefined
      return pruned
    },
    handleProviderChange(event: { provider: string }) {
      return this.pruneMemoryProviderSkills(event.provider)
    },

    setGatewayGuides(rows: readonly HermesGatewayGuideRow[]) {
      gatewayRows = [...rows]
      catalogCache = undefined
    },

    clearViewDedup(sessionKey?: string) {
      if (sessionKey === undefined) viewedBySession.clear()
      else viewedBySession.delete(sessionKey)
    },
    onCompression(sessionKey?: string) {
      this.clearViewDedup(sessionKey)
    },
    viewedInSession(sessionKey: string, nameOrLoadName: string) {
      const set = viewedBySession.get(sessionKey)
      if (set === undefined) return false
      if (set.has(nameOrLoadName)) return true
      for (const loadName of set) {
        const short = loadName.split("/").pop()
        if (short === nameOrLoadName) return true
      }
      return false
    },

    invalidateCache() {
      catalogCache = undefined
      promptLru.clear()
    },
    cacheStats() {
      return { builds, hits, signatureChecks, parseMemoSize: parseMemo.size, rootCacheSize: rootCache.size }
    },
    shadowWarningsEmitted() {
      return shadowWarnings
    },
    async findByName(nameOrLoadName: string) {
      const { entry } = await findEntry(nameOrLoadName)
      return entry
    },
    async findAllByName(name: string) {
      const catalog = await getCatalog()
      return [...catalog.entries, ...catalog.ambiguousEntries, ...catalog.shadowed].filter((e) => e.name === name)
    },
    config() {
      return config
    },
  }
  return service
}

/** Parses the hermes-skills-index feature config (the skills block, flat or nested). */
export function parseHermesSkillsIndexConfig(input: unknown): HermesSkillsConfig {
  return normalizeHermesSkillsConfig(input)
}

export interface HermesSkillsIndexFeatureDeps extends HermesSkillsIndexDeps {}

/**
 * hermes-skills-index microlith (services-only, zero tools this wave).
 * Provides `hermes-skills-index` and registers the W5-consumed service
 * under `hermes-skills-index-service` ({list, view, execute}).
 */
export function createHermesSkillsIndexFeature(deps: HermesSkillsIndexFeatureDeps = {}): MicroFeature<HermesSkillsConfig> {
  return defineFeature<HermesSkillsConfig>({
    name: "hermes-skills-index",
    apiVersion: 1,
    provides: ["hermes-skills-index"],
    configSchema: { parse: parseHermesSkillsIndexConfig },
    init(ctx: FeatureContext<HermesSkillsConfig>) {
      const home = deps.home ?? join(ctx.paths?.dataDir ?? "", "hermes")
      const service = createHermesSkillsIndexService({
        ...deps,
        home,
        projectDir: deps.projectDir ?? ctx.location?.directory,
        config: deps.config ?? ctx.config,
        services: deps.services ?? (() => ctx.services),
      })
      ctx.services.set("hermes-skills-index-service", service)
      ctx.services.set("hermes-skills-index", service)
      ctx.log("hermes-skills-index ready", { roots: service.roots().length })
      return {}
    },
  })
}
