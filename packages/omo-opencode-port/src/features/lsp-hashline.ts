import { existsSync, readdirSync, statSync, type Dirent } from "node:fs"
import { readFile, writeFile } from "node:fs/promises"
import { dirname, isAbsolute, join, resolve } from "node:path"
import { fileURLToPath } from "node:url"
import { defineFeature, type MicroFeature } from "../kernel/micro-feature.ts"

interface FeatureDirsLike {
  paths?: { projectDir?: string }
  location?: { directory?: string }
}

// LSP microlith: registration plus a real filesystem probe. The lsp MCP
// server is spawned by the host from the plain-object record below, but
// lsp_status reports whether the lsp-tools-mcp package and its built dist
// are actually present, instead of claiming availability unconditionally.
export interface LspFeatureOptions {
  lspToolsMcpDir?: string
  baseDir?: string
}

export interface LspProbeOptions {
  lspToolsMcpDir?: string
  dir?: string
  baseDir?: string
  cwd?: string
}

export interface LspToolsMcpProbe {
  available: boolean
  path: string
  distPath: string
  entry?: string
  packagePresent: boolean
  distPresent: boolean
}

const moduleDir = dirname(fileURLToPath(import.meta.url))

function isDirectory(path: string): boolean {
  try {
    return statSync(path).isDirectory()
  } catch {
    return false
  }
}

function isFile(path: string): boolean {
  try {
    return statSync(path).isFile()
  } catch {
    return false
  }
}

function ancestorDirs(start: string): string[] {
  const dirs: string[] = []
  let current = resolve(start)
  for (;;) {
    dirs.push(current)
    const parent = dirname(current)
    if (parent === current) return dirs
    current = parent
  }
}

function findDistEntry(distPath: string): string | undefined {
  if (!isDirectory(distPath)) return undefined
  const found: string[] = []
  const walk = (dir: string, depth: number): void => {
    if (depth < 0) return
    let entries: Dirent[]
    try {
      entries = readdirSync(dir, { withFileTypes: true })
    } catch {
      return
    }
    for (const entry of entries) {
      const entryPath = join(dir, entry.name)
      if (entry.isDirectory()) walk(entryPath, depth - 1)
      else if (/\.(?:js|mjs|cjs)$/.test(entry.name)) found.push(entryPath)
    }
  }
  walk(distPath, 2)
  found.sort()
  return found.find((entryPath) => /index\.(?:js|mjs|cjs)$/.test(entryPath)) ?? found[0]
}

function explicitLspDir(options: LspProbeOptions): string | undefined {
  return (
    options.lspToolsMcpDir ??
    options.dir ??
    (process.env["OMO_LSP_TOOLS_MCP_DIR"] || undefined) ??
    (process.env["LSP_TOOLS_MCP_DIR"] || undefined)
  )
}

export function lspToolsMcpCandidates(options: LspProbeOptions = {}): string[] {
  const cwd = options.cwd ?? process.cwd()
  const absolutize = (path: string): string =>
    isAbsolute(path) ? resolve(path) : resolve(cwd, path)
  const explicit = explicitLspDir(options)
  if (explicit) return [absolutize(explicit)]
  const candidates: string[] = []
  candidates.push(resolve(moduleDir, "../../../lsp-tools-mcp"))
  // Bundle layout: this module is bundled into dist/index.js, so the sibling
  // package sits one level closer than from src/features. Both candidates
  // stay in the list; existence checks pick whichever layout is on disk.
  candidates.push(resolve(moduleDir, "../../lsp-tools-mcp"))
  for (const base of [options.baseDir, cwd]) {
    if (!base) continue
    for (const ancestor of ancestorDirs(base)) {
      candidates.push(join(ancestor, "packages", "lsp-tools-mcp"))
      candidates.push(join(ancestor, "lsp-tools-mcp"))
    }
  }
  return [...new Set(candidates)]
}

export function resolveLspToolsMcpDir(options: LspProbeOptions = {}): string {
  const candidates = lspToolsMcpCandidates(options)
  return candidates.find((candidate) => isDirectory(candidate)) ?? candidates[0] ?? resolve(moduleDir, "../../../lsp-tools-mcp")
}

export function probeLspToolsMcp(options: LspProbeOptions = {}): LspToolsMcpProbe {
  const path = resolveLspToolsMcpDir(options)
  const distPath = join(path, "dist")
  const packagePresent = isFile(join(path, "package.json"))
  const entry = findDistEntry(distPath)
  return {
    available: packagePresent && entry !== undefined,
    path,
    distPath,
    ...(entry !== undefined ? { entry } : {}),
    packagePresent,
    distPresent: entry !== undefined,
  }
}

export type LspMcpExistsFn = (path: string) => boolean

export const LSP_MCP_ENTRY_FILENAME = "cli.js"
export const LSP_MCP_PACKAGE_NAME = "@code-yeongyu/lsp-tools-mcp"

function lspResolverModuleDir(importMetaUrl: string): string {
  try {
    return dirname(fileURLToPath(importMetaUrl))
  } catch {
    return dirname(importMetaUrl.replace(/^file:\/\//, ""))
  }
}

/**
 * Resolves the stdio command that runs the lsp MCP server.
 * Order: (a) the OMO_LSP_MCP_ENTRY env file path when it exists, (b) an
 * explicitly probed package dir, (c) package dirs derived from
 * importMetaUrl for both layouts (bundle: module in dist/, sibling at
 * ../../lsp-tools-mcp; src: module in src/features/, sibling at
 * ../../../lsp-tools-mcp) plus the lspToolsMcpCandidates walk. A found
 * package yields ["bun", "run", <pkg>/dist/cli.js] (bun runs the ESM
 * node-target entry fine). When nothing exists on disk, the documented
 * fallback is ["bunx", "@code-yeongyu/lsp-tools-mcp"], the real published
 * scope; the former @oh-my-opencode/lsp-tools-mcp name never existed and
 * the registry answers 404 for it.
 */
export function resolveLspMcpCommand(
  importMetaUrl: string,
  existsFn: LspMcpExistsFn = existsSync,
  env: Record<string, string | undefined> = process.env,
  options: LspProbeOptions = {},
): string[] {
  const exists = (candidate: string): boolean => {
    try {
      return existsFn(candidate)
    } catch {
      return false
    }
  }
  const envEntryRaw = env["OMO_LSP_MCP_ENTRY"]
  if (typeof envEntryRaw === "string" && envEntryRaw.trim() !== "") {
    const envEntry = isAbsolute(envEntryRaw)
      ? resolve(envEntryRaw)
      : resolve(options.cwd ?? process.cwd(), envEntryRaw)
    if (exists(envEntry)) return ["bun", "run", envEntry]
  }
  const explicitDir = explicitLspDir(options)
  if (explicitDir !== undefined && explicitDir !== "") {
    const cwd = options.cwd ?? process.cwd()
    const explicitPkgDir = isAbsolute(explicitDir) ? resolve(explicitDir) : resolve(cwd, explicitDir)
    const explicitEntry = join(explicitPkgDir, "dist", LSP_MCP_ENTRY_FILENAME)
    if (exists(explicitEntry)) return ["bun", "run", explicitEntry]
  }
  const resolverModuleDir = lspResolverModuleDir(importMetaUrl)
  const pkgDirs = [
    resolve(resolverModuleDir, "../../lsp-tools-mcp"),
    resolve(resolverModuleDir, "../../../lsp-tools-mcp"),
    ...lspToolsMcpCandidates(options),
  ]
  for (const pkgDir of [...new Set(pkgDirs)]) {
    const entry = join(pkgDir, "dist", LSP_MCP_ENTRY_FILENAME)
    if (exists(entry)) return ["bun", "run", entry]
  }
  return ["bunx", LSP_MCP_PACKAGE_NAME]
}

export function createLspFeature(options: LspFeatureOptions = {}): MicroFeature {
  return defineFeature({
    name: "lsp",
    apiVersion: 1,
    provides: ["lsp"],
    claims: { tools: ["lsp_status"], mcps: ["lsp"] },
    init(ctx?: FeatureDirsLike) {
      const ctxBaseDir = options.baseDir ?? ctx?.paths?.projectDir ?? ctx?.location?.directory
      const command = resolveLspMcpCommand(import.meta.url, existsSync, process.env, {
        lspToolsMcpDir: options.lspToolsMcpDir,
        baseDir: ctxBaseDir,
      })
      return {
        mcps: {
          lsp: { type: "local", command },
        },
        tools: {
          lsp_status: {
            description:
              "Probe the lsp-tools-mcp package and its built dist on disk. LSP tools are served by the lsp MCP server when available.",
            args: { path: { type: "string" } },
            async execute(args: Record<string, unknown>) {
              const argDir =
                (typeof args["path"] === "string" ? args["path"] : undefined) ??
                (typeof args["lspToolsMcpDir"] === "string" ? args["lspToolsMcpDir"] : undefined)
              const probe = probeLspToolsMcp({
                lspToolsMcpDir: argDir ?? options.lspToolsMcpDir,
                baseDir: ctxBaseDir,
              })
              const probeCommand = resolveLspMcpCommand(import.meta.url, existsSync, process.env, {
                lspToolsMcpDir: probe.path,
                baseDir: ctxBaseDir,
              })
              return {
                transport: "mcp",
                server: "lsp",
                available: probe.available,
                path: probe.path,
                distPath: probe.distPath,
                ...(probe.entry !== undefined ? { entry: probe.entry } : {}),
                packagePresent: probe.packagePresent,
                distPresent: probe.distPresent,
                command: probeCommand,
                ...(probe.available
                  ? {}
                  : {
                      reason: probe.packagePresent
                        ? "lsp-tools-mcp package found but its dist build is missing or has no JS entry; build it before spawning the MCP server"
                        : "lsp-tools-mcp package not found relative to this module or the project directory",
                    }),
              }
            },
          },
        },
      }
    },
  })
}

// Hashline microlith: stateless tagged-line contract plus real-file edits.
// A tagged line looks like "3#AB12|content" (1-based line number, 4-char id).
// The id is a deterministic hash of the line index and content over the
// alphabet ZPMQVRWSNKTXJBYH, so the same input always yields the same tag.
export const HASHLINE_ALPHABET = "ZPMQVRWSNKTXJBYH"

export function tagIdFor(content: string, index = 0): string {
  let hash = 0x811c9dc5
  const material = `${index}:${content}`
  for (let i = 0; i < material.length; i++) {
    hash ^= material.charCodeAt(i)
    hash = Math.imul(hash, 0x01000193)
  }
  let id = ""
  for (let i = 0; i < 4; i++) {
    id += HASHLINE_ALPHABET[(hash >>> (i * 8)) & 15]
  }
  return id
}

export function tagLine(content: string, index = 0): string {
  return `${index + 1}#${tagIdFor(content, index)}|${content}`
}

export function tagLines(lines: readonly string[]): string[] {
  return lines.map((line, index) => tagLine(line, index))
}

export interface ParsedTaggedLine {
  lineNo: number
  id: string
  content: string
}

const TAGGED_PATTERN = /^(\d+)#([ZPMQVRWSNKTXJBYH]{4})(?:\|([\s\S]*)|\s+([\s\S]*))?$/

export function parseTaggedLine(tagged: string): ParsedTaggedLine | undefined {
  const match = TAGGED_PATTERN.exec(tagged)
  if (!match) return undefined
  return {
    lineNo: Number(match[1]),
    id: match[2] ?? "",
    content: match[3] ?? match[4] ?? "",
  }
}

export function extractTagId(tagged: string): string | undefined {
  return parseTaggedLine(tagged)?.id
}

function normalizeExpectedId(expected: string): string {
  const parsed = parseTaggedLine(expected.trim())
  return (parsed?.id ?? expected.trim()).toUpperCase()
}

// Returns true when the id carried by (or computed for) the tagged line
// matches the expected id. Accepts a bare id, a "line#id" tag, or a full
// tagged line as the expected value.
export function validateEdit(tagged: string, expectedId: string): boolean {
  const parsed = parseTaggedLine(tagged)
  const actualId = parsed ? parsed.id : tagIdFor(tagged, 0)
  return actualId === normalizeExpectedId(expectedId)
}

// Applies an edit to one line of tagged lines (or raw lines, which are
// tagged on the fly for validation and returned raw). Output preserves the
// input style: tagged input gets a re-tagged replacement line. Throws when
// the line number is out of range or the expected tag does not match.
export function applyEdit(
  lines: readonly string[],
  lineNo: number,
  newText: string,
  expectedTag: string,
): string[] {
  const index = lineNo - 1
  if (index < 0 || index >= lines.length) {
    throw new Error(`hashline: line ${lineNo} out of range (1..${lines.length})`)
  }
  const target = lines[index] ?? ""
  const parsed = parseTaggedLine(target)
  const actualId = parsed ? parsed.id : tagIdFor(target, index)
  const expectedId = normalizeExpectedId(expectedTag)
  if (actualId !== expectedId) {
    throw new Error(
      `hashline mismatch at line ${lineNo}: expected ${expectedId}, got ${actualId}`,
    )
  }
  return lines.map((line, i) => {
    if (i !== index) return line
    return parsed ? tagLine(newText, index) : newText
  })
}

function toStringArray(value: unknown): string[] {
  if (Array.isArray(value)) return value.map((item) => String(item))
  if (typeof value === "string" && value.length > 0) return value.split("\n")
  return []
}

function expectedForTarget(target: string, index: number, supplied?: string): string {
  if (typeof supplied === "string" && supplied.length > 0) return supplied
  return extractTagId(target) ?? tagIdFor(parseTaggedLine(target)?.content ?? target, index)
}

export interface HashlineFileEditResult {
  path: string
  lines: string[]
  tagged: string
  content: string
  line: number
  applied: true
  written: true
}

export interface ApplyEditToFileOptions {
  baseDir?: string
}

function splitFileContent(content: string): { lines: string[]; trailingNewline: boolean; eol: string } {
  const eol = content.includes("\r\n") ? "\r\n" : "\n"
  const trailingNewline = content.endsWith("\n")
  const lines = content.length === 0 ? [] : content.split(/\r?\n/)
  if (trailingNewline) lines.pop()
  return { lines, trailingNewline, eol }
}

function joinFileContent(lines: readonly string[], trailingNewline: boolean, eol: string): string {
  if (lines.length === 0) return trailingNewline ? eol : ""
  return lines.join(eol) + (trailingNewline ? eol : "")
}

export function resolveHashlineFilePath(path: string, options: ApplyEditToFileOptions = {}): string {
  return isAbsolute(path) ? resolve(path) : resolve(options.baseDir ?? process.cwd(), path)
}

// Reads a real file, validates the expected hashline tag against the target
// line (raw lines are tagged on the fly, tagged lines use their carried id),
// applies the edit with the same preserve-input-style rules as applyEdit,
// and writes the result back. The file is written only after validation and
// applyEdit succeed, so a mismatch or out-of-range line leaves it untouched.
// The original trailing newline and line-ending style are preserved.
export async function applyEditToFile(
  path: string,
  lineNo: number,
  newText: string,
  expectedTag?: string,
  options: ApplyEditToFileOptions = {},
): Promise<HashlineFileEditResult> {
  const resolvedPath = resolveHashlineFilePath(path, options)
  let content: string
  try {
    content = await readFile(resolvedPath, "utf8")
  } catch (cause) {
    throw new Error(
      `hashline: cannot read file ${resolvedPath}: ${cause instanceof Error ? cause.message : String(cause)}`,
    )
  }
  const { lines, trailingNewline, eol } = splitFileContent(content)
  const target = lines[lineNo - 1] ?? ""
  const expected = expectedForTarget(target, lineNo - 1, expectedTag)
  const updated = applyEdit(lines, lineNo, newText, expected)
  const written = joinFileContent(updated, trailingNewline, eol)
  await writeFile(resolvedPath, written, "utf8")
  return {
    path: resolvedPath,
    lines: updated,
    tagged: updated.join("\n"),
    content: written,
    line: lineNo,
    applied: true,
    written: true,
  }
}

export interface HashlineFeatureOptions {
  baseDir?: string
}

export function createHashlineFeature(options: HashlineFeatureOptions = {}): MicroFeature {
  return defineFeature({
    name: "hashline",
    apiVersion: 1,
    provides: ["hashline"],
    claims: { tools: ["hashline_tag", "hashline_edit"] },
    init(ctx?: FeatureDirsLike) {
      const ctxBaseDir = options.baseDir ?? ctx?.paths?.projectDir ?? ctx?.location?.directory
      return {
        tools: {
          hashline_tag: {
            description: "Tag each line of text with LINE#ID hashline tags.",
            args: { text: { type: "string" } },
            async execute(args: Record<string, unknown>) {
              const text = String(args["text"] ?? "")
              const lines = text.length > 0 ? text.split("\n") : []
              const tagged = tagLines(lines)
              return { tagged: tagged.join("\n"), lines: tagged }
            },
          },
          hashline_edit: {
            description:
              "Apply a hashline-checked edit. With path/filePath, read the real file, validate the tag, apply, and write it back; without a path, edit tagged text in memory. Pass expectedTag/expectedId to validate; mismatch throws and a file is left untouched.",
            args: {
              path: { type: "string" },
              filePath: { type: "string" },
              tagged: { type: "string" },
              line: { type: "number" },
              newText: { type: "string" },
              expectedTag: { type: "string" },
              expectedId: { type: "string" },
            },
            async execute(args: Record<string, unknown>) {
              const lineNo = Number(args["line"] ?? args["lineNo"] ?? 1)
              const newText = String(args["newText"] ?? args["text"] ?? args["replacement"] ?? "")
              const supplied = args["expectedTag"] ?? args["expectedId"]
              const suppliedTag = typeof supplied === "string" && supplied.length > 0 ? supplied : undefined
              const filePath =
                (typeof args["path"] === "string" ? args["path"] : undefined) ??
                (typeof args["filePath"] === "string" ? args["filePath"] : undefined) ??
                (typeof args["file"] === "string" ? args["file"] : undefined)
              if (filePath !== undefined && filePath.length > 0) {
                return applyEditToFile(filePath, lineNo, newText, suppliedTag, { baseDir: ctxBaseDir })
              }
              const lines = toStringArray(args["tagged"])
              const target = lines[lineNo - 1] ?? ""
              const expected = expectedForTarget(target, lineNo - 1, suppliedTag)
              const updated = applyEdit(lines, lineNo, newText, expected)
              return { lines: updated, tagged: updated.join("\n"), line: lineNo, applied: true }
            },
          },
        },
      }
    },
  })
}
