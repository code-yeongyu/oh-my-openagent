// Which non-Linux OS legs a pull request runs (#16456, #16737), with the deciding path and rule for each OS so the
// job summary can say why (ci-fast-path.mjs prints them). Fail open: a path runs both OS legs unless it is OS-neutral
// (web, docs, prose, metadata), code or data whose content shows no platform signal, or a bundle that follows a source
// changed with it. macOS is at least as wide as dev's single full-matrix rule before #16737, and Windows is never
// narrowed; the one narrowing is a changed platform branch that names only win32, which runs Windows alone.
import { readFileSync, statSync } from "node:fs"
import { dirname, join, normalize } from "node:path"
import { fileURLToPath } from "node:url"
import { bundleVerdict } from "./ci-platform-bundles.mjs"
import { buildImportGraph, reachedSignals } from "./ci-platform-reach.mjs"
import {
  branchesOnWin32Only,
  codeFile,
  dataFile,
  GLOBAL_PATHS,
  hasDivergentFs,
  hunkLines,
  isOsNeutralPath,
  MAC_TOKENS,
  OS_PATHS,
  PLATFORM_BRANCH,
  SPAWN,
  toolConfigPath,
  WIN_TOKENS,
} from "./ci-platform-signals.mjs"

const repoRoot = fileURLToPath(new URL("..", import.meta.url))

// The test preload (bunfig.toml `preload`) and every file it reaches by relative import: every root test loads them,
// so a change to one runs every OS.
let preloadClosure
function testPreloadClosure() {
  if (preloadClosure !== undefined) return preloadClosure
  preloadClosure = new Set()
  let bunfig = ""
  try {
    bunfig = readFileSync(join(repoRoot, "bunfig.toml"), "utf8")
  } catch {
    return preloadClosure
  }
  const list = /preload\s*=\s*\[([^\]]*)\]/.exec(bunfig)?.[1] ?? ""
  const stack = [...list.matchAll(/["']([^"']+)["']/g)].map((match) => normalize(match[1]).split("\\").join("/"))
  const resolve = (base) =>
    [base, ...[".ts", ".tsx", ".mts", ".js", ".mjs"].map((ext) => base + ext), `${base}/index.ts`].find(
      (candidate) => statSync(join(repoRoot, candidate), { throwIfNoEntry: false })?.isFile() === true,
    )
  while (stack.length > 0) {
    const file = resolve(stack.pop().replace(/\.(?:m?js)$/, ""))
    if (file === undefined || preloadClosure.has(file)) continue
    preloadClosure.add(file)
    const text = readFileSync(join(repoRoot, file), "utf8")
    for (const match of text.matchAll(/(?:\bfrom\s+|\bimport\s*\(\s*|^\s*import\s+)["'](\.{1,2}\/[^"']+)["']/gm))
      stack.push(
        normalize(join(dirname(file), match[1]))
          .split("\\")
          .join("/"),
      )
  }
  return preloadClosure
}

const both = (reason) => ({ macos: reason, windows: reason })

let importGraph
function reachThroughImports(path) {
  importGraph ??= buildImportGraph(repoRoot)
  return importGraph.forward.has(path) ? reachedSignals(importGraph, path) : {}
}

/** The reason each OS leg is needed for one changed path; an absent key means the path does not need that leg. */
function decidePath(path, changedPaths, readChangedFile, readChangedDiff) {
  // OS-neutral before global: the web app's own manifests (packages/web/bun.lock, package.json, bunfig, tsconfig) are
  // read by no OS leg, and a web-only pull request runs no heavy legs, so selecting an OS here would demand tests the
  // leg never runs (ci-leg-tests-guard.mjs fails it).
  if (isOsNeutralPath(path)) return {}
  if (GLOBAL_PATHS.some((pattern) => pattern.test(path))) return both("global input")
  if (testPreloadClosure().has(path)) return both("test preload")
  const bundle = bundleVerdict(path, changedPaths, repoRoot)
  if (bundle === "follows") return {}
  if (bundle === "orphan") return both("bundle changed without any mapped source")
  if (bundle === "unmapped") return both("generated file no producer maps")
  if (OS_PATHS.some((pattern) => pattern.test(path))) return both("platform path")
  if (toolConfigPath.test(path)) return both("tool configuration (fail open)")
  if (/\.mdx?$/i.test(path)) return both("markdown a skill or test may load (fail open)")
  if (!codeFile.test(path) && !dataFile.test(path)) return both("unmapped path (fail open)")
  const diff = readChangedDiff(path)
  const hunks = diff === undefined ? undefined : hunkLines(diff)
  const content = readChangedFile(path) ?? hunks
  if (content === undefined) return both("content unreadable (fail open)")
  const result = {}
  if (!codeFile.test(path)) {
    // Data (manifests, configs, fixtures): the changed hunks carry the platform signal, e.g. a hook's commandWindows.
    const changed = hunks ?? content
    if (MAC_TOKENS.test(changed)) result.macos = "macOS-specific token in data"
    if (WIN_TOKENS.test(changed)) result.windows = "Windows-specific token in data"
    return result
  }
  if (MAC_TOKENS.test(content)) result.macos = "macOS-specific token"
  if (WIN_TOKENS.test(content)) result.windows = "Windows-specific token"
  // Test files included: a test that spawns or renames behaves per OS like the code it tests.
  if (SPAWN.test(content) || hasDivergentFs(content))
    return { ...both("spawns a process or calls a divergent fs op"), ...result }
  const branch = hunks ?? content
  if (PLATFORM_BRANCH.test(branch)) {
    result.windows ??= "platform branch"
    if (!branchesOnWin32Only(branch)) result.macos ??= "platform branch"
  }
  // A neutral edit still runs an OS whose behaviour it can change through what it loads or what loads it.
  if (!(result.macos && result.windows)) return { ...reachThroughImports(path), ...result }
  return result
}

/**
 * The OS legs a pull request's changed paths select, each with the first deciding path and rule:
 * `{ macos, windows, reasons: { macos?: string, windows?: string } }`.
 */
export function platformsOfChange(changedPaths, readChangedFile, readChangedDiff) {
  const reasons = {}
  for (const path of changedPaths) {
    const decided = decidePath(path, changedPaths, readChangedFile, readChangedDiff)
    for (const os of ["macos", "windows"]) if (decided[os] && !reasons[os]) reasons[os] = `${path} (${decided[os]})`
    if (reasons.macos && reasons.windows) break
  }
  return { macos: Boolean(reasons.macos), windows: Boolean(reasons.windows), reasons }
}

export function isPlatformSensitivePath(path) {
  return OS_PATHS.some((pattern) => pattern.test(path))
}
