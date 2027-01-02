// Select each platform from known inputs and changed lines. Imports only inform test selection.
import { fileURLToPath } from "node:url"
import { bundleVerdict } from "./ci-platform-bundles.mjs"
import { bunLock, inspectLock, packageManifest, inspectManifest, lockReader } from "./ci-platform-lock.mjs"
import {
  changedLines,
  codeFile,
  dataFile,
  GLOBAL_PATHS,
  hasDivergentFs,
  MAC_PATH,
  MAC_TOKENS,
  OS_PATHS,
  PLATFORM_BRANCH,
  SPAWN,
  WIN_PATH,
  WIN_TOKENS,
} from "./ci-platform-signals.mjs"

const repoRoot = fileURLToPath(new URL("..", import.meta.url))
const both = (reason) => ({ macos: reason, windows: reason })
const platform = { macos: "macOS path", windows: "Windows path" }

function pathSignals(path) {
  if (OS_PATHS.some((pattern) => pattern.test(path))) return both("platform path")
  const result = {}
  if (MAC_PATH.test(path)) result.macos = platform.macos
  if (WIN_PATH.test(path)) result.windows = platform.windows
  return result
}

function lineSignals(text, code, testFile) {
  if (code && /^\s*(?:\/\/|\/\*|\* )/.test(text)) return {}
  if (code && SPAWN.test(text)) return both("process invocation")
  // Draining a test's temporary directory list is routine cleanup. Keep individual deletions,
  // permission changes and link operations, which exercise different OS semantics.
  const cleanup =
    testFile &&
    /^\s*(?:for \([^;{}]+\)\s*)?(?:await )?(?:fs\.)?rm(?:Sync)?\(\w+,\s*\{\s*recursive:\s*true,\s*force:\s*true\s*\}\);?\s*$/.test(
      text,
    )
  if (code && !cleanup && hasDivergentFs(text)) return both("platform-dependent filesystem call")
  const result = {}
  if (MAC_TOKENS.test(text)) result.macos = "macOS token"
  if (WIN_TOKENS.test(text)) result.windows = "Windows token"
  if (code && PLATFORM_BRANCH.test(text) && ((!result.macos && !result.windows) || /["']linux["']/.test(text)))
    return both("platform branch")
  return result
}

const automation = /^(?:scripts\/|script\/(?!.*\.test\.)|\.agents\/skills\/[^/]+\/scripts\/)/
const windowsScript =
  /^(?:bunfig\.(?:root-shard-1b\.windows|win2\.parallel\.windows(?:-rest)?|windows-senpi-(?:rest|memory))\.toml|\.github\/scripts\/windows-ci-telemetry\.ps1|script\/(?:bun-panic-retry\.ts|qa\/(?:npm-invocation\.integration|python-kernel-warmup)\.mjs))$/
const macScript =
  /^(?:bunfig\.(?:root-shard-1b|win2\.parallel\.rest)\.toml|\.github\/scripts\/(?:ci-keychain-upgrade|ensure-pwsh|ci-root-shard-2|ci-senpi-(?:posix|pair))\.sh)$/
const ignored = /^(?:docs\/|packages\/web\/|changes\/|\.github\/)|\.mdx?$/i
const manifest =
  /(?:^|\/)(?:manifest\.json|package(?:-lock)?\.json|Cargo\.(?:toml|lock)|tsconfig[^/]*\.json|bunfig[^/]*\.toml)$/
function manifestSignals(text) {
  if (
    /(?:["']?\b(?:os|cpu|(?:pre|post)?install|gypfile|binary)["']?\s*[:=]|target_(?:os|arch)|\bnode-gyp\b)/.test(text)
  )
    return both("platform manifest entry")
  return /(?:\b(?:command(?:Windows)?|script|target|dependencies|bin)\b["']?\s*[:=]|\[target\.|(?:darwin|win32|windows)-(?:arm64|x64))/i.test(
    text,
  )
    ? lineSignals(text, false)
    : {}
}

function decidePath(path, changedPaths, readLock, readChangedDiff) {
  if (GLOBAL_PATHS.some((pattern) => pattern.test(path))) return both("global input")
  const ciInput = windowsScript.test(path) || macScript.test(path)
  const bundle = bundleVerdict(path, changedPaths, repoRoot)
  if (bundle === "follows") return {}
  if (bundle === "orphan") return both("bundle changed without any mapped source")
  if (bundle === "unmapped") return both("generated file no producer maps")
  const isManifest = manifest.test(path)
  if (!ciInput && (ignored.test(path) || automation.test(path)) && !isManifest && !bunLock.test(path)) return {}
  const diff = readChangedDiff(path)
  if (bunLock.test(path)) return inspectLock(diff)
  if (!diff) return both("file diff unavailable")
  if (packageManifest.test(path)) return inspectManifest(path, diff, readLock)
  if (ciInput) {
    if (changedLines(diff).next().done) return both("file diff unavailable")
    return windowsScript.test(path) ? { windows: "Windows CI input" } : { macos: "macOS CI input" }
  }
  const result = isManifest ? {} : pathSignals(path)
  const testFile = /\.(?:test|spec)\.[cm]?[jt]sx?$/.test(path)
  const code = codeFile.test(path)
  let sawLine = false
  for (const { text, location } of changedLines(diff)) {
    sawLine = true
    const signals = isManifest
      ? manifestSignals(text)
      : code || dataFile.test(path)
        ? lineSignals(text, code, testFile)
        : {}
    for (const os of ["macos", "windows"]) if (signals[os]) result[os] ??= `${signals[os]} at ${location}`
    if (result.macos && result.windows) break
  }
  return sawLine ? { ...result, scoped: code } : both("file diff unavailable")
}

export function platformsOfChange(changedPaths, readChangedFile, readChangedDiff, collect) {
  const reasons = {}
  const readLock = lockReader(readChangedFile)
  for (const path of changedPaths) {
    const decided = decidePath(path, changedPaths, readLock, readChangedDiff)
    for (const os of ["macos", "windows"]) {
      if (!decided[os]) continue
      reasons[os] ??= path + " (" + decided[os] + ")"
      collect?.(os, decided.scoped ? path : null)
    }
    if (!collect && reasons.macos && reasons.windows) break
  }
  return { macos: Boolean(reasons.macos), windows: Boolean(reasons.windows), reasons }
}

export function isPlatformSensitivePath(path) {
  return (
    !manifest.test(path) && !ignored.test(path) && !automation.test(path) && Object.keys(pathSignals(path)).length > 0
  )
}
