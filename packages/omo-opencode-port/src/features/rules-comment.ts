import { readFile, readdir, realpath } from "node:fs/promises"
import { isAbsolute, join, relative, resolve, sep } from "node:path"
import { defineFeature, type MicroFeature } from "../kernel/micro-feature.ts"

// Rules injector microlith: appends the CONTENTS of rule files found under
// the project to the system context. Sources are scanned in precedence
// order: .omo/rules, .claude/rules, .cursor/rules, then
// .github/instructions. Only .md and .mdc files are read. Entries whose
// name starts with "desktop" are skipped. Files are deduplicated by name
// (and by canonical path), so the first source wins. Content is capped
// per file and in total, with a truncation marker when a cap is hit.
// Unreadable or missing dirs and files yield no lines (best-effort).

export const RULES_SOURCE_DIRS = [
  ".omo/rules",
  ".claude/rules",
  ".cursor/rules",
  ".github/instructions",
] as const

export const RULES_PER_FILE_MAX_CHARS = 8000
export const RULES_TOTAL_MAX_CHARS = 32000
export const DEFAULT_RULE_PER_FILE_MAX_CHARS = RULES_PER_FILE_MAX_CHARS
export const DEFAULT_RULE_TOTAL_MAX_CHARS = RULES_TOTAL_MAX_CHARS
export const MAX_RULE_FILE_CHARS = RULES_PER_FILE_MAX_CHARS
export const MAX_RULES_TOTAL_CHARS = RULES_TOTAL_MAX_CHARS

export interface RulesInjectorDeps {
  projectDir?: string
  rulesDir?: string
  rulesDirs?: string[]
  dirs?: string[]
  maxPerFileChars?: number
  perFileMaxChars?: number
  maxFileChars?: number
  maxTotalChars?: number
  totalMaxChars?: number
  maxChars?: number
}

export interface RuleFileRef {
  name: string
  path: string
  relativePath: string
  sourceDir: string
}

export interface LoadedRule extends RuleFileRef {
  content: string
  truncated: boolean
  originalLength: number
}

export type RuleFile = LoadedRule

function pickCap(...values: Array<number | undefined>): number | undefined {
  for (const value of values) {
    if (typeof value === "number" && Number.isFinite(value) && value >= 0) {
      return Math.floor(value)
    }
  }
  return undefined
}

function resolvePerFileCap(deps?: RulesInjectorDeps): number {
  return (
    pickCap(deps?.maxPerFileChars, deps?.perFileMaxChars, deps?.maxFileChars) ??
    RULES_PER_FILE_MAX_CHARS
  )
}

function resolveTotalCap(deps?: RulesInjectorDeps): number {
  return (
    pickCap(deps?.maxTotalChars, deps?.totalMaxChars, deps?.maxChars) ??
    RULES_TOTAL_MAX_CHARS
  )
}

export function formatTruncationMarker(omittedChars: number, cap: number): string {
  return `[truncated: omitted ${omittedChars} chars after ${cap} chars]`
}

function formatTotalTruncationMarker(totalCap: number): string {
  return `[truncated: rules omitted after ${totalCap} chars]`
}

function isDesktopName(name: string): boolean {
  return name.toLowerCase().startsWith("desktop")
}

function isRuleFileName(name: string): boolean {
  if (isDesktopName(name)) return false
  const lower = name.toLowerCase()
  return lower.endsWith(".md") || lower.endsWith(".mdc")
}

function resolveDir(projectDir: string, dir: string): string {
  return isAbsolute(dir) ? resolve(dir) : resolve(projectDir, dir)
}

function resolveRulesDirs(projectDir: string, deps?: RulesInjectorDeps): string[] {
  const dirs: string[] = []
  const push = (dir: string): void => {
    const absolute = resolveDir(projectDir, dir)
    if (!dirs.includes(absolute)) dirs.push(absolute)
  }
  for (const dir of deps?.rulesDirs ?? []) push(dir)
  for (const dir of deps?.dirs ?? []) push(dir)
  if (deps?.rulesDir) push(deps.rulesDir)
  for (const source of RULES_SOURCE_DIRS) push(source)
  return dirs
}

function toRelativePath(projectDir: string, absolutePath: string): string {
  const rel = relative(projectDir, absolutePath)
  if (!rel || rel.startsWith("..")) return absolutePath
  return rel.split(sep).join("/")
}

async function canonicalPath(path: string): Promise<string> {
  try {
    return await realpath(path)
  } catch {
    return resolve(path)
  }
}

async function listRefsInDir(dirAbs: string, projectDir: string): Promise<RuleFileRef[]> {
  let entries
  try {
    entries = await readdir(dirAbs, { withFileTypes: true })
  } catch {
    return []
  }
  const sorted = [...entries].sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0))
  const refs: RuleFileRef[] = []
  for (const entry of sorted) {
    if (!isRuleFileName(entry.name)) continue
    if (!entry.isFile() && !entry.isSymbolicLink()) continue
    const absolutePath = join(dirAbs, entry.name)
    refs.push({
      name: entry.name,
      path: absolutePath,
      relativePath: toRelativePath(projectDir, absolutePath),
      sourceDir: dirAbs,
    })
  }
  return refs
}

export async function listRuleFiles(
  projectDir: string,
  deps?: RulesInjectorDeps,
): Promise<RuleFileRef[]> {
  const seenNames = new Set<string>()
  const seenPaths = new Set<string>()
  const result: RuleFileRef[] = []
  for (const dir of resolveRulesDirs(projectDir, deps)) {
    for (const ref of await listRefsInDir(dir, projectDir)) {
      const nameKey = ref.name.toLowerCase()
      const pathKey = await canonicalPath(ref.path)
      if (seenNames.has(nameKey) || seenPaths.has(pathKey)) continue
      seenNames.add(nameKey)
      seenPaths.add(pathKey)
      result.push(ref)
    }
  }
  return result
}

export async function listRuleFileNames(
  projectDir: string,
  deps?: RulesInjectorDeps,
): Promise<string[]> {
  return (await listRuleFiles(projectDir, deps)).map((ref) => ref.name)
}

export async function loadRules(
  projectDir: string,
  deps?: RulesInjectorDeps,
): Promise<LoadedRule[]> {
  const perFileCap = resolvePerFileCap(deps)
  const refs = await listRuleFiles(projectDir, deps)
  const loaded: LoadedRule[] = []
  for (const ref of refs) {
    let raw: string
    try {
      raw = await readFile(ref.path, "utf8")
    } catch {
      continue
    }
    const truncated = raw.length > perFileCap
    const body = truncated ? raw.slice(0, perFileCap) : raw
    const content = truncated
      ? `${body}\n${formatTruncationMarker(raw.length - perFileCap, perFileCap)}`
      : body
    loaded.push({ ...ref, content, truncated, originalLength: raw.length })
  }
  return loaded
}

export const collectRules = loadRules
export const readRuleFiles = loadRules

export function formatRuleBlock(rule: LoadedRule): string {
  return `[rule: ${rule.relativePath}]\n${rule.content}`
}

export function buildRulesSystemLines(
  rules: readonly LoadedRule[],
  deps?: RulesInjectorDeps,
): string[] {
  const totalCap = resolveTotalCap(deps)
  const lines: string[] = []
  let used = 0
  for (const rule of rules) {
    const block = formatRuleBlock(rule)
    const separator = lines.length > 0 ? 1 : 0
    if (used + separator + block.length <= totalCap) {
      lines.push(block)
      used += separator + block.length
      continue
    }
    const remaining = totalCap - used - separator
    if (remaining <= 0) break
    const marker = formatTotalTruncationMarker(totalCap)
    if (remaining > marker.length + 1) {
      lines.push(`${block.slice(0, remaining - marker.length - 1)}\n${marker}`)
    } else {
      lines.push(block.slice(0, remaining))
    }
    break
  }
  return lines
}

function isSystemOutput(value: unknown): value is { system: string[] } {
  return (
    typeof value === "object" &&
    value !== null &&
    Array.isArray((value as Record<string, unknown>)["system"])
  )
}

export function createRulesInjectorFeature(deps?: RulesInjectorDeps): MicroFeature {
  return defineFeature({
    name: "rules-injector",
    apiVersion: 1,
    provides: ["rules"],
    init(ctx) {
      const projectDir = deps?.projectDir ?? ctx.paths.projectDir ?? ctx.location.directory
      return {
        hooks: [
          {
            slot: "request.context.system",
            mode: "open",
            handler: async (...args: unknown[]) => {
              const output = isSystemOutput(args[1]) ? args[1] : isSystemOutput(args[0]) ? args[0] : undefined
              if (!output) return
              const rules = await loadRules(projectDir, deps)
              for (const line of buildRulesSystemLines(rules, deps)) output.system.push(line)
            },
          },
        ],
      }
    },
  })
}

// Comment checker microlith: flags known slop markers in text or in a
// real file. Violations carry 1-based line and column numbers.
export interface SlopViolation {
  pattern: string
  match: string
  line: number
  lineNumber: number
  column: number
}

export const SLOP_FILLER_WORDS: readonly string[] = [
  "simply",
  "obviously",
  "clearly",
  "moreover",
  "furthermore",
]

interface IndexedViolation extends SlopViolation {
  index: number
}

export function lineAndColumnAt(text: string, index: number): { line: number; column: number } {
  const clamped = Math.max(0, Math.min(index, text.length))
  const before = text.slice(0, clamped)
  const line = before.split("\n").length
  const lineStart = before.lastIndexOf("\n") + 1
  return { line, column: clamped - lineStart + 1 }
}

export function findSlopViolations(text: string): SlopViolation[] {
  const found: IndexedViolation[] = []
  const add = (pattern: string, match: string, index: number): void => {
    const { line, column } = lineAndColumnAt(text, index)
    found.push({ pattern, match, line, lineNumber: line, column, index })
  }
  for (const hit of text.matchAll(/\u2014/g)) {
    add("em-dash", hit[0], hit.index)
  }
  for (const word of SLOP_FILLER_WORDS) {
    const pattern = new RegExp(`\\b${word}\\b`, "gi")
    for (const hit of text.matchAll(pattern)) {
      add(word, hit[0], hit.index)
    }
  }
  found.sort((a, b) => a.index - b.index)
  return found.map(({ pattern, match, line, lineNumber, column }) => ({
    pattern,
    match,
    line,
    lineNumber,
    column,
  }))
}

export function findSlop(text: string): string[] {
  return findSlopViolations(text).map((violation) => violation.match)
}

export interface FileSlopScan {
  path: string
  file: string
  filePath: string
  resolvedPath: string
  violations: SlopViolation[]
  error?: string
}

export async function scanFileForSlop(filePath: string, baseDir?: string): Promise<FileSlopScan> {
  const resolvedPath = isAbsolute(filePath)
    ? resolve(filePath)
    : resolve(baseDir ?? process.cwd(), filePath)
  try {
    const text = await readFile(resolvedPath, "utf8")
    return {
      path: filePath,
      file: filePath,
      filePath,
      resolvedPath,
      violations: findSlopViolations(text),
    }
  } catch (err) {
    if (!isAbsolute(filePath) && baseDir && resolve(baseDir) !== process.cwd()) {
      const cwdPath = resolve(process.cwd(), filePath)
      try {
        const text = await readFile(cwdPath, "utf8")
        return {
          path: filePath,
          file: filePath,
          filePath,
          resolvedPath: cwdPath,
          violations: findSlopViolations(text),
        }
      } catch {
        // fall through to the error result for the baseDir resolution
      }
    }
    const message = err instanceof Error ? err.message : String(err)
    return {
      path: filePath,
      file: filePath,
      filePath,
      resolvedPath,
      violations: [],
      error: `cannot read file ${filePath}: ${message}`,
    }
  }
}

export const scanFile = scanFileForSlop
export const checkFileForSlop = scanFileForSlop

export async function findSlopViolationsInFile(
  filePath: string,
  baseDir?: string,
): Promise<SlopViolation[]> {
  return (await scanFileForSlop(filePath, baseDir)).violations
}

export interface CommentCheckerDeps {
  projectDir?: string
  baseDir?: string
  cwd?: string
}

const FILE_PATH_ARG_KEYS = ["path", "filePath", "file_path", "filepath", "file"] as const

function firstStringArg(
  args: Record<string, unknown>,
  keys: readonly string[],
): string | undefined {
  for (const key of keys) {
    const value = args[key]
    if (typeof value === "string" && value.length > 0) return value
  }
  return undefined
}

export function createCommentCheckerFeature(deps?: CommentCheckerDeps): MicroFeature {
  return defineFeature({
    name: "comment-checker",
    apiVersion: 1,
    provides: ["comment-checker"],
    claims: { tools: ["comment_check"] },
    init(ctx) {
      const baseDir =
        deps?.projectDir ??
        deps?.baseDir ??
        deps?.cwd ??
        ctx.paths.projectDir ??
        ctx.location.directory ??
        process.cwd()
      return {
        tools: {
          comment_check: {
            description:
              "Check text or a real file path for slop markers: em-dash and filler words. File scans report 1-based line numbers.",
            args: {
              text: { type: "string" },
              path: { type: "string" },
              filePath: { type: "string" },
              file: { type: "string" },
            },
            async execute(args: Record<string, unknown>) {
              const record: Record<string, unknown> =
                args && typeof args === "object" ? args : {}
              const pathArg = firstStringArg(record, FILE_PATH_ARG_KEYS)
              if (pathArg !== undefined) {
                const scan = await scanFileForSlop(pathArg, baseDir)
                if (scan.error) {
                  return {
                    path: scan.path,
                    file: scan.file,
                    filePath: scan.filePath,
                    resolvedPath: scan.resolvedPath,
                    violations: scan.violations,
                    error: scan.error,
                  }
                }
                return {
                  path: scan.path,
                  file: scan.file,
                  filePath: scan.filePath,
                  resolvedPath: scan.resolvedPath,
                  violations: scan.violations,
                }
              }
              const textArg = firstStringArg(record, ["text", "content"])
              const text = textArg ?? String(record["text"] ?? "")
              return { violations: findSlopViolations(text) }
            },
          },
        },
      }
    },
  })
}
