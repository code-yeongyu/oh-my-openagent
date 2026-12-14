// Import reachability for per-OS selection (#16737, review on #16738): a platform-neutral edit still changes platform
// behaviour when the module is loaded by, or loads, a module that branches on the platform, spawns, calls a divergent
// fs op or names OS machinery. Follows relative imports only: package-name imports tie 38 packages into one cycle, so
// following them would select every OS for every change and measure nothing. Each tracked code file's own signals are
// read from the checkout (the pull request's merge commit in CI).
import { execFileSync } from "node:child_process"
import { readFileSync } from "node:fs"
import { join, posix } from "node:path"
import {
  branchesOnWin32Only,
  codeFile,
  hasDivergentFs,
  MAC_TOKENS,
  OS_PATHS,
  PLATFORM_BRANCH,
  SPAWN,
  WIN_TOKENS,
} from "./ci-platform-signals.mjs"

const SKIPPED = /(?:^|\/)(?:dist|node_modules|vendor|install-dist)\/|\.generated\.|\.d\.[cm]?ts$/
const IMPORT =
  /(?:\bfrom\s+|\bimport\s*\(\s*|^\s*import\s+|\brequire\(\s*|^\s*export\s+[^;]*?\bfrom\s+)["'](\.{1,2}\/[^"']+)["']/gm
const EXTENSIONS = ["", ".ts", ".tsx", ".mts", ".cts", ".js", ".mjs", ".cjs", "/index.ts", "/index.tsx", "/index.js"]

/** The relative-import graph of the tracked code files under `root`: forward and reverse edges by repo path. */
export function buildImportGraph(root, listFiles = defaultListFiles, readFile = defaultReadFile) {
  const files = new Set(listFiles(root).filter((path) => codeFile.test(path) && !SKIPPED.test(path)))
  const forward = new Map()
  const reverse = new Map()
  const resolve = (from, specifier) => {
    const base = posix.normalize(posix.join(posix.dirname(from), specifier))
    const stem = base.replace(/\.(?:[cm]?js)$/, "")
    for (const candidate of [base, ...EXTENSIONS.map((ext) => stem + ext)]) if (files.has(candidate)) return candidate
    return undefined
  }
  for (const file of files) {
    const text = readFile(root, file)
    if (text === undefined) continue
    const targets = new Set()
    for (const match of text.matchAll(IMPORT)) {
      const target = resolve(file, match[1])
      if (target !== undefined && target !== file) targets.add(target)
    }
    forward.set(file, targets)
    for (const target of targets) {
      if (!reverse.has(target)) reverse.set(target, new Set())
      reverse.get(target).add(file)
    }
  }
  return { root, forward, reverse, readFile }
}

/** The OS legs one file's own content or location names, with the rule; empty when it has no platform signal. */
export function ownSignals(path, text) {
  if (OS_PATHS.some((pattern) => pattern.test(path))) return { macos: "platform path", windows: "platform path" }
  const result = {}
  if (MAC_TOKENS.test(text)) result.macos = "macOS-specific token"
  if (WIN_TOKENS.test(text)) result.windows = "Windows-specific token"
  if (SPAWN.test(text) || hasDivergentFs(text)) {
    result.macos ??= "spawn or divergent fs"
    result.windows ??= "spawn or divergent fs"
  }
  if (PLATFORM_BRANCH.test(text)) {
    result.windows ??= "platform branch"
    if (!branchesOnWin32Only(text)) result.macos ??= "platform branch"
  }
  return result
}

/**
 * The OS legs a changed code file needs through the files it loads (forward closure) and the files that load it
 * (reverse closure), each reason naming the reached file and its signal.
 */
export function reachedSignals(graph, path) {
  const result = {}
  const signalsOf = new Map()
  const walk = (edges, direction) => {
    const seen = new Set([path])
    const queue = [...(edges.get(path) ?? [])]
    while (queue.length > 0 && !(result.macos && result.windows)) {
      const file = queue.shift()
      if (seen.has(file)) continue
      seen.add(file)
      if (!signalsOf.has(file)) signalsOf.set(file, ownSignals(file, graph.readFile(graph.root, file) ?? ""))
      const own = signalsOf.get(file)
      for (const os of ["macos", "windows"]) if (own[os]) result[os] ??= `${direction} ${file}: ${own[os]}`
      for (const next of edges.get(file) ?? []) if (!seen.has(next)) queue.push(next)
    }
  }
  walk(graph.forward, "loads")
  walk(graph.reverse, "loaded by")
  return result
}

function defaultListFiles(root) {
  try {
    return execFileSync("git", ["ls-files", "-z"], { cwd: root, encoding: "utf8", maxBuffer: 64 * 1024 * 1024 })
      .split("\0")
      .filter(Boolean)
  } catch {
    return []
  }
}

function defaultReadFile(root, path) {
  try {
    return readFileSync(join(root, path), "utf8")
  } catch {
    return undefined
  }
}

