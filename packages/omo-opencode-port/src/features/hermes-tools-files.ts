// Hermes-parity reimplementation (Nous Research Hermes Agent, MIT).
// Source behavior: `hermes-agent` tools/builtin/files/tool.py
// (READ_FILE_SCHEMA / WRITE_FILE_SCHEMA / PATCH_SCHEMA / SEARCH_FILES_SCHEMA):
// read_file returns LINE_NUM|CONTENT with offset/limit pagination and
// ~100K char truncation on a line boundary, directory paths list instead;
// write_file is total overwrite creating parent dirs; patch is targeted
// find-and-replace (unique match unless replace_all; whitespace-drift fuzzy
// fallback) returning a unified diff; search_files is one grep/glob tool.
// W5 rows H040-H108 (T03-T06). REAL implementations over node:fs with path
// confinement to injected roots; no shell, no network, no engine dep.

import { existsSync, mkdirSync, readdirSync, readFileSync, realpathSync, statSync, writeFileSync } from "node:fs"
import { basename, dirname, join, resolve, sep } from "node:path"
import type { V1ToolDefinition } from "../kernel/host-types.ts"
import { defineFeature, type FeatureContext, type MicroFeature } from "../kernel/micro-feature.ts"
import type { HermesDispatchHandler } from "./hermes-dispatch.ts"

export const HERMES_FILES_TOOL_NAMES = ["read_file", "write_file", "patch", "search_files"] as const

export interface HermesFilesSchemaDef {
  name: string
  description: string
  parameters: Record<string, unknown>
}

export const HERMES_FILES_SCHEMAS: Record<string, HermesFilesSchemaDef> = {
  read_file: {
    name: "read_file",
    description: "Read a text file with line numbers (LINE_NUM|CONTENT) and offset/limit pagination, or list a directory. Reads over about 100K chars truncate on a line boundary with a notice. Reading registers the path with the read-before-write guard patch depends on.",
    parameters: {
      type: "object",
      properties: {
        path: { type: "string", description: "File or directory path, confined to the configured roots" },
        offset: { type: "integer", description: "1-based first line to return (default 1)" },
        limit: { type: "integer", description: "Maximum lines to return (default 2000)" },
      },
      required: ["path"],
    },
  },
  write_file: {
    name: "write_file",
    description: "Replace a file's full contents, creating parent directories. Total overwrite by design (targeted edits belong in patch). Existing non-empty files that were never read in this session need overwrite=true.",
    parameters: {
      type: "object",
      properties: {
        path: { type: "string" },
        content: { type: "string" },
        overwrite: { type: "boolean", description: "Allow overwriting an existing non-empty file never read this session (default false)" },
      },
      required: ["path", "content"],
    },
  },
  patch: {
    name: "patch",
    description: "Targeted find-and-replace edit. Exact match first, then a unique whitespace-normalized match. Repeated matches refuse unless replace_all=true. Returns a unified diff. Requires a prior read (or write) of the path in this session.",
    parameters: {
      type: "object",
      properties: {
        path: { type: "string" },
        old_string: { type: "string" },
        new_string: { type: "string" },
        replace_all: { type: "boolean" },
      },
      required: ["path", "old_string", "new_string"],
    },
  },
  search_files: {
    name: "search_files",
    description: "Content search and filename search in one tool. target='content' (default) greps file contents; target='files' matches filenames against pattern as a glob. Supports path confinement, file_glob filter, limit/offset, order, and context lines.",
    parameters: {
      type: "object",
      properties: {
        pattern: { type: "string" },
        target: { type: "string", enum: ["content", "files"] },
        path: { type: "string" },
        file_glob: { type: "string" },
        limit: { type: "integer" },
        offset: { type: "integer" },
        order: { type: "string", enum: ["asc", "desc"] },
        output_mode: { type: "string", enum: ["matches", "paths"] },
        context: { type: "integer" },
      },
      required: ["pattern"],
    },
  },
}

export interface HermesFilesDeps {
  /** Confined roots. Default: the feature location directory (host) or cwd (standalone handlers). */
  roots?: readonly string[]
  root?: string
}

const MAX_READ_CHARS = 100_000
const MAX_WRITE_CHARS = 5_000_000
const MAX_SEARCH_FILE_BYTES = 2_000_000
const SKIP_DIRS = new Set([".git", "node_modules"])

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value)
}

function refuse(code: string, error: string): Record<string, unknown> {
  return { ok: false, code, error }
}

function stringArg(args: Record<string, unknown>, key: string): string {
  const value = args[key]
  return typeof value === "string" ? value : ""
}

function intArg(args: Record<string, unknown>, key: string, fallback: number): number {
  const value = args[key]
  return typeof value === "number" && Number.isFinite(value) ? Math.floor(value) : fallback
}

function globToRegExp(glob: string): RegExp {
  let out = ""
  for (let i = 0; i < glob.length; i += 1) {
    const ch = glob[i]!
    if (ch === "*") {
      if (glob[i + 1] === "*") {
        out += ".*"
        i += 1
        if (glob[i + 1] === "/") i += 1
      } else {
        out += "[^/]*"
      }
    } else if (ch === "?") {
      out += "[^/]"
    } else {
      out += ch.replace(/[.+^${}()|[\]\\]/g, "\\$&")
    }
  }
  return new RegExp(`^${out}$`)
}

function unifiedDiff(before: string, after: string, pathLabel: string): string {
  const a = before.split("\n")
  const b = after.split("\n")
  const m = a.length
  const n = b.length
  const dp: number[][] = Array.from({ length: m + 1 }, () => new Array<number>(n + 1).fill(0))
  for (let i = m - 1; i >= 0; i -= 1) {
    for (let j = n - 1; j >= 0; j -= 1) {
      dp[i]![j] = a[i] === b[j] ? dp[i + 1]![j + 1]! + 1 : Math.max(dp[i + 1]![j]!, dp[i]![j + 1]!)
    }
  }
  const lines: string[] = [`--- ${pathLabel}`, `+++ ${pathLabel}`]
  let i = 0
  let j = 0
  while (i < m && j < n) {
    if (a[i] === b[j]) {
      lines.push(` ${a[i]}`)
      i += 1
      j += 1
    } else if (dp[i + 1]![j]! >= dp[i]![j + 1]!) {
      lines.push(`-${a[i]}`)
      i += 1
    } else {
      lines.push(`+${b[j]}`)
      j += 1
    }
  }
  while (i < m) {
    lines.push(`-${a[i]}`)
    i += 1
  }
  while (j < n) {
    lines.push(`+${b[j]}`)
    j += 1
  }
  return lines.join("\n")
}

export function createHermesFilesHandlers(deps: HermesFilesDeps = {}): Record<string, HermesDispatchHandler> {
  const readPaths = new Set<string>()
  const writtenPaths = new Set<string>()

  const rootsOf = (callCtx: Record<string, unknown>): string[] => {
    if (deps.roots !== undefined && deps.roots.length > 0) return deps.roots.map((r) => resolve(r))
    if (deps.root !== undefined) return [resolve(deps.root)]
    const profileHome = callCtx["profileHome"]
    if (typeof profileHome === "string" && profileHome !== "") return [resolve(profileHome)]
    const locationDir = callCtx["locationDirectory"]
    if (typeof locationDir === "string" && locationDir !== "") return [resolve(locationDir)]
    return [resolve(process.cwd())]
  }

  const confine = (
    roots: readonly string[],
    input: string,
  ): { ok: true; abs: string } | { ok: false; result: Record<string, unknown> } => {
    for (const root of roots) {
      const candidate = resolve(root, input)
      let realRoot: string
      try {
        realRoot = realpathSync(root)
      } catch {
        realRoot = root
      }
      // Existing targets must realpath inside a root; new targets check the parent.
      let probe = candidate
      while (!existsSync(probe)) {
        const parent = dirname(probe)
        if (parent === probe) break
        probe = parent
      }
      let realProbe: string
      try {
        realProbe = realpathSync(probe)
      } catch {
        realProbe = probe
      }
      if (realProbe !== realRoot && !realProbe.startsWith(realRoot + sep)) continue
      const tail = candidate.slice(probe.length)
      const abs = tail === "" ? realProbe : realProbe + tail
      if (abs !== realRoot && !abs.startsWith(realRoot + sep)) continue
      return { ok: true, abs }
    }
    return {
      ok: false,
      result: refuse("hermes_files_path_outside_roots", `path '${input}' is outside every configured root; refused by confinement`),
    }
  }

  const readFile: HermesDispatchHandler = (args, callCtx) => {
    const rawPath = stringArg(args, "path")
    if (rawPath === "") return refuse("missing_argument", "read_file requires a non-empty path")
    const confined = confine(rootsOf(callCtx), rawPath)
    if (!confined.ok) return confined.result
    const abs = confined.abs
    if (!existsSync(abs)) return refuse("file_not_found", `read_file: no such file '${rawPath}'`)
    const stat = statSync(abs)
    if (stat.isDirectory()) {
      const entries = readdirSync(abs, { withFileTypes: true })
        .filter((e) => !SKIP_DIRS.has(e.name))
        .map((e) => ({ name: e.name, type: e.isDirectory() ? "directory" : e.isSymbolicLink() ? "symlink" : "file" }))
        .sort((a, b) => a.name.localeCompare(b.name))
      return { path: rawPath, type: "directory", entries, total_entries: entries.length }
    }
    const head = readFileSync(abs).subarray(0, 8192)
    if (head.includes(0)) return refuse("binary_file_refused", `read_file: '${rawPath}' looks binary (NUL byte in the first 8KB); refused`)
    const text = readFileSync(abs, "utf8")
    const allLines = text.split("\n")
    const offset = Math.max(1, intArg(args, "offset", 1))
    const limit = Math.max(1, intArg(args, "limit", 2000))
    const startIdx = Math.min(offset - 1, allLines.length)
    const slice = allLines.slice(startIdx, startIdx + limit)
    const numbered: string[] = []
    let chars = 0
    let truncated = false
    for (let k = 0; k < slice.length; k += 1) {
      const line = `${startIdx + k + 1}|${slice[k]!}`
      if (chars + line.length > MAX_READ_CHARS) {
        truncated = true
        break
      }
      numbered.push(line)
      chars += line.length + 1
    }
    readPaths.add(abs)
    return {
      path: rawPath,
      type: "file",
      start_line: startIdx + 1,
      end_line: startIdx + numbered.length,
      total_lines: allLines.length,
      truncated,
      content: numbered.join("\n"),
    }
  }

  const writeFile: HermesDispatchHandler = (args, callCtx) => {
    const rawPath = stringArg(args, "path")
    const content = args["content"]
    if (rawPath === "") return refuse("missing_argument", "write_file requires a non-empty path")
    if (typeof content !== "string") return refuse("missing_argument", "write_file requires string content")
    if (content.length > MAX_WRITE_CHARS) return refuse("write_too_large", `write_file: content exceeds ${MAX_WRITE_CHARS} chars; refused`)
    const confined = confine(rootsOf(callCtx), rawPath)
    if (!confined.ok) return confined.result
    const abs = confined.abs
    if (existsSync(abs) && statSync(abs).isFile()) {
      const size = statSync(abs).size
      const overwrite = args["overwrite"] === true
      if (size > 0 && !readPaths.has(abs) && !writtenPaths.has(abs) && !overwrite) {
        return refuse(
          "hermes_write_overwrite_guard",
          `write_file: '${rawPath}' exists (${size} bytes) and was never read this session; pass overwrite=true to replace it`,
        )
      }
    }
    mkdirSync(dirname(abs), { recursive: true })
    writeFileSync(abs, content, "utf8")
    writtenPaths.add(abs)
    return { path: rawPath, written: true, bytes: Buffer.byteLength(content, "utf8") }
  }

  const normalizedLines = (text: string): string[] => text.split("\n").map((l) => l.trim())

  const patch: HermesDispatchHandler = (args, callCtx) => {
    const rawPath = stringArg(args, "path")
    const oldString = stringArg(args, "old_string")
    const newString = args["new_string"]
    if (rawPath === "") return refuse("missing_argument", "patch requires a non-empty path")
    if (oldString === "") return refuse("missing_argument", "patch requires a non-empty old_string")
    if (typeof newString !== "string") return refuse("missing_argument", "patch requires string new_string")
    const confined = confine(rootsOf(callCtx), rawPath)
    if (!confined.ok) return confined.result
    const abs = confined.abs
    if (!existsSync(abs)) return refuse("file_not_found", `patch: no such file '${rawPath}'`)
    if (!readPaths.has(abs) && !writtenPaths.has(abs)) {
      return refuse("hermes_patch_read_before_write", `patch: '${rawPath}' was not read this session; read_file it first (read-before-write guard)`)
    }
    const before = readFileSync(abs, "utf8")
    const replaceAll = args["replace_all"] === true
    let replacements = 0
    let after: string
    const exactCount = before.split(oldString).length - 1
    if (exactCount > 0) {
      if (exactCount > 1 && !replaceAll) {
        return refuse("hermes_patch_ambiguous_match", `patch: old_string occurs ${exactCount} times in '${rawPath}'; include more context or pass replace_all=true`)
      }
      replacements = exactCount
      after = replaceAll ? before.split(oldString).join(newString) : before.replace(oldString, newString)
    } else {
      // Whitespace-drift fallback: unique normalized-line-sequence match.
      const hay = normalizedLines(before)
      const needle = normalizedLines(oldString)
      const hits: number[] = []
      for (let s = 0; s + needle.length <= hay.length; s += 1) {
        let match = true
        for (let k = 0; k < needle.length; k += 1) {
          if (hay[s + k] !== needle[k]) {
            match = false
            break
          }
        }
        if (match) hits.push(s)
      }
      if (hits.length === 0) return refuse("hermes_patch_no_match", `patch: old_string not found in '${rawPath}' (exact or whitespace-normalized)`)
      if (hits.length > 1 && !replaceAll) {
        return refuse("hermes_patch_ambiguous_match", `patch: old_string matches ${hits.length} places under whitespace normalization in '${rawPath}'; disambiguate or pass replace_all=true`)
      }
      const beforeLines = before.split("\n")
      const newLines = newString.split("\n")
      const chosen = replaceAll ? hits : [hits[0]!]
      const out: string[] = []
      let cursor = 0
      for (const start of chosen) {
        out.push(...beforeLines.slice(cursor, start))
        out.push(...newLines)
        cursor = start + needle.length
        replacements += 1
      }
      out.push(...beforeLines.slice(cursor))
      after = out.join("\n")
    }
    if (after === before) return refuse("hermes_patch_no_op", "patch: replacement leaves the file unchanged; refused as a no-op")
    writeFileSync(abs, after, "utf8")
    writtenPaths.add(abs)
    return { path: rawPath, patched: true, replacements, diff: unifiedDiff(before, after, basename(rawPath)) }
  }

  const walk = (dir: string, out: string[]): void => {
    let entries
    try {
      entries = readdirSync(dir, { withFileTypes: true })
    } catch {
      return
    }
    entries.sort((a, b) => a.name.localeCompare(b.name))
    for (const entry of entries) {
      if (SKIP_DIRS.has(entry.name)) continue
      const full = join(dir, entry.name)
      if (entry.isDirectory()) walk(full, out)
      else if (entry.isFile()) out.push(full)
    }
  }

  const searchFiles: HermesDispatchHandler = (args, callCtx) => {
    const pattern = stringArg(args, "pattern")
    if (pattern === "") return refuse("missing_argument", "search_files requires a non-empty pattern")
    const roots = rootsOf(callCtx)
    const rawSub = stringArg(args, "path")
    let baseAbs = roots[0]!
    if (rawSub !== "") {
      const confined = confine(roots, rawSub)
      if (!confined.ok) return confined.result
      baseAbs = confined.abs
    }
    const target = stringArg(args, "target") === "files" ? "files" : "content"
    const fileGlob = stringArg(args, "file_glob")
    const limit = Math.max(1, intArg(args, "limit", 100))
    const offset = Math.max(0, intArg(args, "offset", 0))
    const contextLines = Math.max(0, intArg(args, "context", 0))
    const desc = args["order"] === "desc"
    const outputMode = args["output_mode"] === "paths" ? "paths" : "matches"
    if (!existsSync(baseAbs)) return refuse("file_not_found", `search_files: no such path '${rawSub || "."}'`)
    const files: string[] = []
    if (statSync(baseAbs).isDirectory()) walk(baseAbs, files)
    else files.push(baseAbs)
    const ordered = desc ? [...files].reverse() : files
    const relOf = (abs: string): string => {
      for (const root of roots) {
        if (abs === root || abs.startsWith(root + sep)) return abs.slice(root.length).replace(/^[/\\]/, "").split(sep).join("/")
      }
      return basename(abs)
    }
    const globRe = fileGlob !== "" ? globToRegExp(fileGlob) : undefined
    const passesGlob = (abs: string): boolean => {
      if (globRe === undefined) return true
      const rel = relOf(abs)
      return globRe.test(rel) || globRe.test(basename(abs))
    }
    if (target === "files") {
      const nameRe = globToRegExp(pattern)
      const matched = ordered.filter((f) => passesGlob(f) && (nameRe.test(basename(f)) || nameRe.test(relOf(f))))
      const page = matched.slice(offset, offset + limit)
      return {
        target,
        total_matches: matched.length,
        matches: page.map((f) => ({ path: relOf(f) })),
      }
    }
    let regex: RegExp | undefined
    try {
      regex = new RegExp(pattern)
    } catch {
      regex = undefined
    }
    const matches: Array<Record<string, unknown>> = []
    let total = 0
    for (const abs of ordered) {
      if (!passesGlob(abs)) continue
      let stat
      try {
        stat = statSync(abs)
      } catch {
        continue
      }
      if (stat.size > MAX_SEARCH_FILE_BYTES) continue
      let text: string
      try {
        const buf = readFileSync(abs)
        if (buf.subarray(0, 8192).includes(0)) continue
        text = buf.toString("utf8")
      } catch {
        continue
      }
      const lines = text.split("\n")
      for (let idx = 0; idx < lines.length; idx += 1) {
        const line = lines[idx]!
        const hit = regex !== undefined ? regex.test(line) : line.includes(pattern)
        if (!hit) continue
        total += 1
        if (matches.length < offset + limit) {
          const entry: Record<string, unknown> = { path: relOf(abs), line: idx + 1, text: line }
          if (contextLines > 0) {
            entry["context"] = lines.slice(Math.max(0, idx - contextLines), Math.min(lines.length, idx + contextLines + 1))
          }
          matches.push(entry)
        }
      }
    }
    const page = matches.slice(offset, offset + limit)
    return {
      target,
      total_matches: total,
      matches: outputMode === "paths" ? page.map((m) => ({ path: m["path"] })) : page,
    }
  }

  return { read_file: readFile, write_file: writeFile, patch, search_files: searchFiles }
}

export function parseHermesToolsFilesConfig(input: unknown): Record<string, unknown> {
  if (input !== null && typeof input === "object" && !Array.isArray(input)) {
    return input as Record<string, unknown>
  }
  return {}
}

export function createHermesToolsFilesFeature(deps: HermesFilesDeps = {}): MicroFeature<Record<string, unknown>> {
  return defineFeature<Record<string, unknown>>({
    name: "hermes-tools-files",
    apiVersion: 1,
    provides: ["hermes-tools-files"],
    configSchema: { parse: parseHermesToolsFilesConfig },
    claims: { tools: [...HERMES_FILES_TOOL_NAMES] },
    init(ctx: FeatureContext<Record<string, unknown>>) {
      const effectiveDeps: HermesFilesDeps = {
        ...deps,
        roots: deps.roots ?? deps.root !== undefined ? (deps.roots ?? [deps.root!]) : [ctx.location.directory],
      }
      const handlers = createHermesFilesHandlers(effectiveDeps)
      const tools: Record<string, V1ToolDefinition> = {}
      for (const name of HERMES_FILES_TOOL_NAMES) {
        const schema = HERMES_FILES_SCHEMAS[name]!
        const handler = handlers[name]!
        tools[name] = {
          description: schema.description,
          args: schema.parameters,
          execute: async (args: Record<string, unknown>, toolCtx: { sessionID: string }) =>
            handler(args, { sessionID: toolCtx.sessionID, tool: name, locationDirectory: ctx.location.directory }),
        }
      }
      ctx.services.set("hermes-tools-files", { handlers, schemas: HERMES_FILES_SCHEMAS })
      return { tools }
    },
  })
}
