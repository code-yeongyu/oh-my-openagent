import { execFileSync } from "node:child_process"
import { readFileSync } from "node:fs"
import { dirname, join, resolve } from "node:path"
import { fileURLToPath } from "node:url"
import { POSTHOG_SINK_ALLOWLIST, QUERY_ONLY_ALLOWLIST, GENERATED_FILES } from "./posthog-sink-allowlist.mjs"

// Structural ratchet: a new sink fails; removing a sink requires removing its exemption.
// Scan source, not bundles, tests/fixtures, declarations, or vendored/tool-state trees.
export function isSource(path) {
  if (!/\.(?:[cm]?[jt]sx?|rs|py|go)$/.test(path) || /\.d\.[cm]?ts$/.test(path)) return false
  if (/\.(?:test|spec|test-support|fixture)\./.test(path)) return false
  if (
    path
      .split("/")
      .some((part) =>
        [
          ".repos",
          ".omo",
          ".worktrees",
          "node_modules",
          "dist",
          "test",
          "tests",
          "__tests__",
          "fixtures",
          "__fixtures__",
          "test-support",
          "references",
          "docs",
        ].includes(part),
      )
  )
    return false
  // These files define signatures and policy, never send telemetry: this checker, its allowlist, and the secret
  // scanner's rules, which match the public project token shape (#16167).
  if (["script/check-posthog-sinks.mjs", "script/posthog-sink-allowlist.mjs", ".gitleaks.toml"].includes(path))
    return false
  return !GENERATED_FILES.some((pattern) => pattern.test(path))
}

export function hasSink(source) {
  return (
    /\b(?:from|import|require(?:\.resolve)?)\s*(?:\(\s*)?["'](?:posthog(?:-[\w-]+)?|@posthog\/[\w/-]+)(?:\/[^"']*)?["']/.test(
      source,
    ) ||
    /\bnew\s+PostHog\b/.test(source) ||
    /\b[a-z0-9-]+\.i\.posthog\.com\b/i.test(source) ||
    /\bphc_[a-zA-Z0-9_]+/.test(source) ||
    /(?:["'`](?:https?:\/\/[^\s"'`]+)?|\})\/(?:batch|capture|i\/v0\/e|e)\/?(?=["'`?#])/.test(source) ||
    // Include the shared constructors so adapters cannot add a second native leg.
    /\bcreateTelemetryClient\s*\(|\bcreateDefaultPostHogTransport\b/.test(source)
  )
}

function hasQuery(source) {
  return /https:\/\/(?:us|eu)\.posthog\.com\/api\/projects\/[^\s"'`]+\/query\/?/.test(source)
}

export function evaluate(sources, allowlist = POSTHOG_SINK_ALLOWLIST, queries = QUERY_ONLY_ALLOWLIST) {
  const failures = []
  const sinks = new Set()
  const queryFiles = new Set()
  for (const { path, source } of sources) {
    if (hasSink(source)) {
      sinks.add(path)
      if (!Object.hasOwn(allowlist, path)) failures.push("Unexpected PostHog sink: " + path)
    }
    if (hasQuery(source)) {
      queryFiles.add(path)
      if (!Object.hasOwn(queries, path)) failures.push("Unreviewed PostHog query path: " + path)
    }
  }
  for (const [path, reason] of Object.entries(allowlist)) {
    if (!sinks.has(path)) failures.push("Stale PostHog sink allowlist entry: " + path)
    if (!reason.trim()) failures.push("Missing sink tracking reason: " + path)
  }
  // Query permissions never exempt SDK imports, keys, or ingest endpoints.
  for (const [path, reason] of Object.entries(queries)) {
    if (!queryFiles.has(path)) failures.push("Stale PostHog query allowlist entry: " + path)
    if (!reason.trim()) failures.push("Missing query review reason: " + path)
  }
  return failures
}

export function checkTree(root, allowlist = POSTHOG_SINK_ALLOWLIST, queries = QUERY_ONLY_ALLOWLIST) {
  const paths = execFileSync("git", ["ls-files", "--cached", "--others", "--exclude-standard", "-z"], {
    cwd: root,
    encoding: "utf8",
    maxBuffer: 64 * 1024 * 1024,
  })
    .split("\0")
    .filter(Boolean)
  const sources = []
  for (const path of new Set(paths)) {
    if (!isSource(path)) continue
    try {
      sources.push({ path, source: readFileSync(join(root, path), "utf8") })
    } catch (error) {
      // A deleted tracked source must make its allowlist entry stale.
      if (error.code !== "ENOENT") throw error
    }
  }
  return { failures: evaluate(sources, allowlist, queries), scanned: sources.length }
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const root = resolve(dirname(fileURLToPath(import.meta.url)), "..")
  const { failures, scanned } = checkTree(root)
  for (const failure of failures) console.error(failure)
  console.log("posthog-single-sink: " + scanned + " source files; " + failures.length + " violations")
  if (failures.length) {
    console.error("Send telemetry only through the collector. Remove stale exemptions as the migration lands.")
    process.exitCode = 1
  }
}
