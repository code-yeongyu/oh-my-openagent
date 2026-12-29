// ci-mode runs under Node before installing dependencies. Ask Git for both complete revisions of Bun's
// JSON-with-trailing-commas lockfile so removed edges and unchanged transitive dependencies are visible.
import { isDeepStrictEqual } from "node:util"
import { changedLines, MAC_TOKENS, WIN_TOKENS } from "./ci-platform-signals.mjs"

export const bunLock = /(?:^|\/)bun\.lock$/
export const packageManifest = /(?:^|\/)package\.json$/
const dependencyFields = ["dependencies", "devDependencies", "optionalDependencies", "peerDependencies"]
const nativeLoader =
  /^(?:node-addon-api|node-gyp-build(?:-optional-packages)?|prebuild-install|bindings|nan|@mapbox\/node-pre-gyp)$/
const nativeFile = /\.(?:node|dll|dylib|so|exe)$/i

function parse(text) {
  // Preserve commas inside JSON strings, including escaped quotes.
  return JSON.parse(text.replace(/"(?:[^"\\]|\\.)*"|,(?=\s*[}\]])/g, (token) => (token === "," ? "" : token)))
}

function revisions(diff) {
  const body = diff?.split(/^@@ .*@@.*$/m)
  if (body?.length !== 2) return undefined
  const lines = body[1].split("\n")
  return ["-", "+"].map((side) => {
    const text = lines
      .filter((line) => line.startsWith(" ") || line.startsWith(side))
      .map((line) => line.slice(1))
      .join("\n")
    return text ? parse(text) : undefined
  })
}

function changedKeys(left = {}, right = {}) {
  return [...new Set([...Object.keys(left), ...Object.keys(right)])].filter(
    (key) => !isDeepStrictEqual(left[key], right[key]),
  )
}

function changedRoots(before, after) {
  const roots = new Set(changedKeys(before?.packages, after?.packages))
  for (const workspace of changedKeys(before?.workspaces, after?.workspaces)) {
    for (const field of dependencyFields) {
      const left = before?.workspaces?.[workspace]?.[field]
      const right = after?.workspaces?.[workspace]?.[field]
      for (const name of changedKeys(left, right)) roots.add(name)
    }
  }
  for (const name of changedKeys(before?.overrides, after?.overrides)) roots.add(name)
  return roots
}

// Bun puts a private resolution under its nearest parent, e.g. "@scope/parent/child".
function resolve(packages, parent, name) {
  while (parent) {
    const key = `${parent}/${name}`
    if (Object.hasOwn(packages, key)) return key
    const ancestor = parent.replace(/(?:^|\/)(?:@[^/]+\/)?[^/]+$/, "")
    if (ancestor === parent) break
    parent = ancestor
  }
  return name
}

function supports(os, target) {
  const names = [os].flat().filter(Boolean)
  return !names.includes("!" + target) && (names.includes(target) || names.every((name) => name.startsWith("!")))
}

function findNative(lock, roots, target, lines) {
  const pending = new Map([...roots].map((name) => [name, name]))
  for (const [key, root] of pending) {
    const entry = lock.packages[key]
    const workspace = entry?.[0]?.split("@workspace:")[1]
    const meta = workspace ? lock.workspaces?.[workspace] : entry?.[2]
    const platformName = /(?:^|[-/])(darwin|win32|windows|linux)-(?:x64|arm64|ia32)(?:-|$)/.exec(key)?.[1]
    if (!supports(meta?.os ?? (platformName === "windows" ? "win32" : platformName), target)) continue
    const deps = dependencyFields.flatMap((field) => Object.keys(meta?.[field] ?? {}))
    const bins = typeof meta?.bin === "string" ? [meta.bin] : Object.values(meta?.bin ?? {})
    if (
      meta?.os ||
      meta?.cpu ||
      meta?.gypfile ||
      meta?.binary ||
      bins.some((bin) => nativeFile.test(bin)) ||
      deps.some((name) => nativeLoader.test(name)) ||
      nativeFile.test(key) ||
      platformName
    ) {
      const rule = root === key ? `native package ${root}` : `${root} pulls in native package ${key}`
      return atLine(rule, root, lines)
    }
    for (const name of deps) {
      const child = resolve(lock.packages, key, name)
      if (!pending.has(child)) pending.set(child, root)
    }
  }
  return undefined
}

function atLine(rule, key, lines) {
  const line = lines.find(({ text }) => text.includes(JSON.stringify(key))) ?? lines[0]
  return line ? rule + " at " + line.location : rule
}

function inspectDependencies(locks, roots, lines) {
  const reasons = {}
  for (const lock of locks) {
    if (!lock) continue
    if (!lock.packages || typeof lock.packages !== "object") throw new Error("missing packages")
    reasons.macos ??= findNative(lock, roots, "darwin", lines)
    reasons.windows ??= findNative(lock, roots, "win32", lines)
  }
  return reasons
}

export function inspectLock(diff) {
  const unavailable = { macos: "lock diff unavailable", windows: "lock diff unavailable" }
  try {
    const pair = revisions(diff)
    if (!pair?.some(Boolean) || changedLines(diff).next().done) return unavailable
    return inspectDependencies(pair, changedRoots(...pair), [...changedLines(diff)])
  } catch {
    return unavailable
  }
}

export function inspectManifest(path, diff, readLock) {
  const lines = [...changedLines(diff)]
  const both = (rule) => ({ macos: rule, windows: rule })
  try {
    if (!lines.length) return both("manifest diff unavailable")
    const [before = {}, after = {}] = revisions(diff)
    for (const key of changedKeys(before, after)) {
      if (["os", "cpu", "gypfile", "binary"].includes(key)) return both(atLine("platform constraint", key, lines))
    }
    const result = {}
    for (const name of changedKeys(before.scripts, after.scripts)) {
      if (/^(?:pre|post)?install$/.test(name)) return both(atLine("install script", name, lines))
      const command = [before.scripts?.[name], after.scripts?.[name]].join(" ")
      if (MAC_TOKENS.test(command)) result.macos = atLine("macOS command", name, lines)
      if (WIN_TOKENS.test(command)) result.windows = atLine("Windows command", name, lines)
    }
    const roots = new Set(
      [...dependencyFields, "overrides"].flatMap((field) => changedKeys(before[field], after[field])),
    )
    if (!roots.size) return result
    const loader = [...roots].find((name) => nativeLoader.test(name))
    if (loader) return both(atLine("native loader", loader, lines))
    const lock = readLock(path.replace(/package\.json$/, "bun.lock")) ?? readLock("bun.lock")
    return { ...inspectDependencies([lock ?? { packages: {} }], roots, lines), ...result }
  } catch {
    return both("manifest diff unavailable")
  }
}

export function lockReader(readFile) {
  const cache = new Map()
  return (path) => {
    if (!cache.has(path)) {
      const content = readFile(path)
      cache.set(path, content ? parse(content) : undefined)
    }
    return cache.get(path)
  }
}
