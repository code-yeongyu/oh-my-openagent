import { execFileSync } from "node:child_process"
import { readFileSync } from "node:fs"
import { dirname, join, resolve } from "node:path"
import { fileURLToPath } from "node:url"
import { POSTHOG_SINK_ALLOWLIST, QUERY_ONLY_ALLOWLIST, GENERATED_FILES } from "./posthog-sink-allowlist.mjs"

// Structural ratchet: a new sink fails; removing a sink requires removing its exemption.
// Scan source, not bundles, tests/fixtures, declarations, or vendored/tool-state trees.
export function isSource(path) {
  if (!/\.(?:[cm]?[jt]sx?|rs|py|go)$/.test(path) && !isConfig(path)) return false
  if (/\.d\.[cm]?ts$/.test(path)) return false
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

// Config files and env templates (JSON, YAML incl. workflows, TOML, .env, .dev.vars, shell, Dockerfile)
// can carry a project key or ingest host but no client code.
export function isConfig(path) {
  return (
    /\.(?:json|jsonc|ya?ml|toml|tf|tfvars|ini|properties|sh|bash|zsh|ps1|cmd|bat)$/.test(path) ||
    /(?:^|\/)(?:\.env(?:\.[\w.-]+)?|\.dev\.vars(?:\.[\w.-]+)?|(?:[\w.-]+\.)?(?:Dockerfile|Containerfile)[\w.-]*)$/.test(
      path,
    )
  )
}

// Config may name any PostHog host: us., eu., app. and *.i. all accept captures.
function configHasKeyOrHost(path, source) {
  if (/\bphc_[a-zA-Z0-9_]+/.test(source) || /posthog\.com\b/i.test(source)) return true
  if (!/\.jsonc?$/.test(path)) return hasKeyConfigName(source)
  // In JSON a name is config only as an object key or a NAME=value (knip ignore lists name constants as values).
  return [...source.matchAll(/"([^"\n]{1,200})"\s*:|(?<![\w-])([\w-]+)\s*=/g)].some(([, key, assigned]) =>
    hasKeyConfigName(key ?? assigned ?? ""),
  )
}

function hasKeyOrHost(source) {
  return (
    /\b[a-z0-9-]+\.i\.posthog\.com\b/i.test(source) ||
    /\b(?:us|eu|app)\.posthog\.com(?=[:/"'`?#]|$)(?!\/api\/projects\/[^\s"'`]+\/query\/?["'`])/i.test(source) ||
    /\bphc_[a-zA-Z0-9_]+/.test(source)
  )
}

// A name that sets a PostHog project key or ingest host (POSTHOG_KEY, POSTHOG_API_KEY, POSTHOG_HOST,
// DEFAULT_POSTHOG_API_KEY, posthogHost, ...). Only the collector holds one. Read-only query
// credentials (POSTHOG_PERSONAL_API_KEY, POSTHOG_API_HOST) are not capture config.
export function hasKeyConfigName(source) {
  return /(?:^|[^A-Za-z0-9])posthog[_-]?(?:(?:project|ingest|capture)[_-]?)?(?:(?:(?:api|write)[_-]?)?(?:key|token)|host(?:name)?|url)(?![A-Za-z0-9])/i.test(
    source,
  )
}

export function hasSink(source, path = "") {
  if (isConfig(path)) return configHasKeyOrHost(path, source)
  return (
    hasKeyConfigName(source) ||
    /\b(?:from|import|require(?:\.resolve)?)\s*(?:\(\s*)?["'](?:posthog(?:-[\w-]+)?|@posthog\/[\w/-]+)(?:\/[^"']*)?["']/.test(
      source,
    ) ||
    /\bnew\s+PostHog\b/.test(source) ||
    hasKeyOrHost(source) ||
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
    if (hasSink(source, path)) {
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
