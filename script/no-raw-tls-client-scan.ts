import { existsSync, readFileSync, readdirSync, statSync } from "node:fs"
import { generatedOutputRequirements, importMapTargets, pluginRequiredOutputs } from "./plugin-required-outputs"
import { execFileSync } from "node:child_process"
import path from "node:path"
import { findRawTlsClients, normalizeCallText } from "./no-raw-tls-client"
import type { AllowlistEntry, RawTlsHit, ScanItem, ScanVerdict } from "./no-raw-tls-client"
import { evaluateBundlePins } from "./no-raw-tls-client-bundle-pins"

export { findRawTlsClients, normalizeCallText } from "./no-raw-tls-client"
export type { AllowlistEntry, RawTlsHit, ScanItem, ScanVerdict } from "./no-raw-tls-client"

function repoRootFrom(start: string): string {
  let dir = start
  for (;;) {
    if (existsSync(path.join(dir, "bun.lock")) || existsSync(path.join(dir, ".git"))) {
      return dir
    }
    const parent = path.dirname(dir)
    if (parent === dir) {
      throw new Error("repo root sentinel not found")
    }
    dir = parent
  }
}

export const WORKSPACE_ROOT = repoRootFrom(import.meta.dir)

export function evaluateShippedSource(scan: ScanItem[], allowlist: AllowlistEntry[]): ScanVerdict {
  const offenders: string[] = [],
    stale: string[] = []
  const matched = new Map<AllowlistEntry, number>(allowlist.map((entry) => [entry, 0] as const))
  const calls = new Map(allowlist.map((entry) => [entry, normalizeCallText(entry.call)] as const))
  const scannedPaths = new Set(scan.map((item) => item.path))
  const bundles = new Set(allowlist.flatMap((entry) => entry.bundles ?? []))
  const kinds = new Map<AllowlistEntry, string>()
  const pinnedBundleHits: [string, RawTlsHit[]][] = []
  for (const item of [...scan].sort((a, b) => Number(bundles.has(a.path)) - Number(bundles.has(b.path)))) {
    const unpinned: RawTlsHit[] = []
    for (const hit of findRawTlsClients(item.content, item.path)) {
      const entry = allowlist.find((candidate) => candidate.file === item.path && calls.get(candidate) === hit.text)
      if (entry) {
        matched.set(entry, (matched.get(entry) ?? 0) + 1)
        kinds.set(entry, hit.id)
      } else unpinned.push(hit)
    }
    if (bundles.has(item.path)) pinnedBundleHits.push([item.path, unpinned])
    else offenders.push(...unpinned.map((hit) => item.path + ":" + hit.line + "  " + hit.text))
  }
  for (const [bundle, hits] of pinnedBundleHits) {
    const verdict = evaluateBundlePins(bundle, hits, allowlist, kinds)
    offenders.push(...verdict.offenders)
    stale.push(...verdict.stale)
  }
  for (const entry of allowlist) {
    for (const bundle of entry.bundles ?? [])
      if (!scannedPaths.has(bundle))
        stale.push(bundle + ": listed by the entry for " + entry.file + " but no longer scanned")
    const seen = matched.get(entry) ?? 0
    if (!scannedPaths.has(entry.file)) {
      stale.push(entry.file + ": stale allowlist entry (no longer scanned)")
    } else if (seen !== entry.count) {
      stale.push(entry.file + ": expected " + entry.call + " x" + entry.count + ", found x" + seen)
    }
    if (!entry.reason?.trim()) {
      stale.push(entry.file + ": allowlist entry without a reason")
    }
  }
  return { offenders, stale }
}

export function listTrackedFiles(): string[] {
  return execFileSync("git", ["ls-files", "-z"], { cwd: WORKSPACE_ROOT, encoding: "utf8", maxBuffer: 64 * 1024 * 1024 })
    .split("\0")
    .filter(Boolean)
}

// Only ENOENT is tolerated (review D4): a vanished tracked file is a race,
// anything else (permissions, EISDIR) must fail loudly, not shrink scope.
export function readSourceFile(absolutePath: string): string | null {
  try {
    return readFileSync(absolutePath, "utf8")
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return null
    throw error
  }
}

const SOURCE_EXTENSIONS = new Set([".ts", ".tsx", ".js", ".mjs", ".cjs"])
const EXCLUDED_SEGMENTS = new Set([
  "test",
  "tests",
  "__tests__",
  "fixtures",
  "__fixtures__",
  "test-support",
  "test-fixtures",
  "references",
  "docs",
  "node_modules",
])

export function isScannedSourceFile(relativePath: string): boolean {
  const name = relativePath.slice(relativePath.lastIndexOf("/") + 1)
  if (/\.(test|spec)\.[a-z]+$/.test(name)) return false
  if (name.endsWith(".d.ts")) return false
  if (!SOURCE_EXTENSIONS.has(path.extname(name))) return false
  const segments = relativePath.split("/")
  if (segments.some((segment) => EXCLUDED_SEGMENTS.has(segment))) return false
  return true
}

// Build-generated (gitignored) runtimes that ship inside the plugin
// payloads. omowright is our own repo (lead decision B, 2026-10-10): its
// built runtime stays IN scope. The tls.connect there is the bundled
// ws@8.21.3 WebSocket client, whose host and servername come from
// new URL(address).hostname (verified on Bun 1.4.2, omowright#40; the
// omowright repo now has its own guard, omowright#41). git ls-files never
// lists these files - they exist only after a build - so this explicit
// probe is how the guard reaches them: scanned and pinned when present,
// entries skipped when no build ran (nothing exists to guard). The list
// is also the complete manifest of what stage-omowright-runtime.mjs
// stages per plugin tree (the JavaScript in STAGED_FILES: index.js +
// page-bundle.js; the extensionless LICENSE is not a source file):
// evaluateBuiltRuntimeProbe fails CI on a missing entry and on any
// staged runtime file the list does not name, so a staging-path change
// cannot silently shrink the guard's scope.
export const KNOWN_BUILT_RUNTIMES = [
  "packages/omo-codex/plugin/skills/browser/runtime/omowright/index.js",
  "packages/omo-codex/plugin/skills/browser/runtime/omowright/page-bundle.js",
  "packages/omo-senpi/plugin/skills/browser/runtime/omowright/index.js",
  "packages/omo-senpi/plugin/skills/browser/runtime/omowright/page-bundle.js",
]

// Truly third-party npm-dependency bundles would be named here, one
// comment per bundle. None are tracked today: git ls-files already keeps
// untracked node_modules out of the scan (review O1).
export const THIRD_PARTY_EXCLUDED_BUNDLES: string[] = []

export function isKnownBuiltRuntime(relativePath: string): boolean {
  return KNOWN_BUILT_RUNTIMES.includes(relativePath) || isGeneratedOutput(relativePath)
}

// The shipped bundles are build outputs that git does not track (#13192), and bundled third-party code enters what we
// ship only through them, so the scan reads them from the built tree. The set is derived from
// script/generated-bundles.json: every scannable file under a pattern's fixed directory that the pattern matches. A
// literal pattern names one output that must exist in CI; a pattern with a wildcard must match at least one file.
const GENERATED_PATTERNS: readonly string[] = (
  JSON.parse(readFileSync(path.join(WORKSPACE_ROOT, "script", "generated-bundles.json"), "utf8")) as {
    patterns: string[]
  }
).patterns

function isGeneratedOutput(relativePath: string): boolean {
  return GENERATED_PATTERNS.some((pattern) => new RegExp(pattern).test(relativePath))
}

function patternDirectory(pattern: string): string {
  const body = pattern.replace(/^\^/, "")
  const meta = body.search(/[\\[\](){}*+?|$]/)
  const fixed = meta < 0 ? body : body.slice(0, meta)
  return fixed.slice(0, fixed.lastIndexOf("/"))
}

export function discoverGeneratedOutputs(): string[] {
  const found = new Set<string>()
  const walk = (relative: string): void => {
    let entries: Array<{ name: string; isDirectory(): boolean }>
    try {
      entries = readdirSync(path.join(WORKSPACE_ROOT, relative), { withFileTypes: true })
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return
      throw error
    }
    for (const entry of entries) {
      const rel = relative + "/" + entry.name
      if (entry.isDirectory()) walk(rel)
      else if (isGeneratedOutput(rel) && isScannedSourceFile(rel)) found.add(rel)
    }
  }
  for (const directory of new Set(GENERATED_PATTERNS.map(patternDirectory))) walk(directory)
  return [...found].sort()
}

// Every output the plugin needs (plugin-required-outputs.ts, the same definition the omo-ai payload gate uses), per
// output: a list pattern is never met by any one built file. Outputs that are not scannable source (wasm, text,
// personas) are the payload gate's to require, not this scan's.
export function generatedOutputScanRequirements(
  pluginOutputs: readonly string[] = pluginRequiredOutputs(
    importMapTargets(path.join(WORKSPACE_ROOT, "packages", "omo-senpi", "plugin", "package.json")),
  ),
): { label: string; regex: RegExp }[] {
  // Declarations carry no runtime code, so a declaration-only branch (the remote SDK's types tree) is not scanned.
  return generatedOutputRequirements(GENERATED_PATTERNS, pluginOutputs).filter(
    (requirement) =>
      !requirement.regex.source.endsWith("\\.d\\.ts$") &&
      (requirement.label.startsWith("a path matching") || isScannedSourceFile(requirement.label)),
  )
}

export function evaluateGeneratedOutputProbe(input: {
  requirements: readonly { label: string; regex: RegExp }[]
  discovered: readonly string[]
  ci: string | undefined
}): string[] {
  if (input.ci === undefined) return []
  return input.requirements
    .filter((requirement) => !input.discovered.some((file) => requirement.regex.test(file)))
    .map(
      (requirement) =>
        "CI: built output missing: " +
        requirement.label +
        " (script/generated-bundles.json). The job must build the generated outputs before this scan so it reads what ships.",
    )
}

export type BuiltRuntimeProbeVerdict = { scanned: string[]; failures: string[] }

// CI contract for the gitignored built runtimes (review B4): locally an
// absent runtime just means no build ran, but CI always builds before
// running tests, so an absent KNOWN_BUILT_RUNTIMES file means the staging
// path drifted and the guard silently lost coverage. When CI is set,
// every known runtime must exist, and every scannable file discovered
// under a plugin skills runtime/omowright/ directory must be listed.
export function evaluateBuiltRuntimeProbe(input: {
  known: readonly string[]
  present: (relativePath: string) => boolean
  discovered: readonly string[]
  ci: string | undefined
}): BuiltRuntimeProbeVerdict {
  const scanned: string[] = []
  const failures: string[] = []
  for (const runtime of input.known) {
    if (input.present(runtime)) {
      scanned.push(runtime)
      continue
    }
    if (input.ci !== undefined) {
      failures.push(
        "CI: expected built runtime to exist: " +
          runtime +
          " (KNOWN_BUILT_RUNTIMES). The omowright staging path may have moved; update KNOWN_BUILT_RUNTIMES so the guard still scans it.",
      )
    }
  }
  if (input.ci !== undefined) {
    for (const found of input.discovered) {
      if (!input.known.includes(found)) {
        failures.push(
          "CI: built omowright runtime missing from KNOWN_BUILT_RUNTIMES: " + found + ". Add it so the guard scans it.",
        )
      }
    }
  }
  return { scanned, failures }
}

// Every scannable file under a packages/*/plugin/skills/**/runtime/
// omowright/ directory - gitignored build output that only a tree walk
// reaches (git ls-files never lists it). Symlinked directories are
// followed so a symlinked skills sync cannot hide staged files.
export function discoverPluginBuiltRuntimes(): string[] {
  const found: string[] = []
  const isDirectory = (
    dir: string,
    entry: { name: string; isDirectory(): boolean; isSymbolicLink(): boolean },
  ): boolean => {
    if (entry.isDirectory()) return true
    if (!entry.isSymbolicLink()) return false
    return statSync(path.join(dir, entry.name)).isDirectory()
  }
  const walk = (dir: string, relative: string, inside: boolean): void => {
    let entries: Array<{ name: string; isDirectory(): boolean; isSymbolicLink(): boolean }>
    try {
      entries = readdirSync(dir, { withFileTypes: true })
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return
      throw error
    }
    for (const entry of entries) {
      if (entry.name === "node_modules") continue
      const rel = relative + "/" + entry.name
      if (isDirectory(dir, entry)) {
        const entersOmowright = entry.name === "omowright" && relative.endsWith("/runtime")
        walk(path.join(dir, entry.name), rel, inside || entersOmowright)
      } else if (inside && isScannedSourceFile(rel)) {
        found.push(rel)
      }
    }
  }
  for (const pkg of readdirSync(path.join(WORKSPACE_ROOT, "packages"), { withFileTypes: true })) {
    if (pkg.name === "node_modules") continue
    if (!isDirectory(path.join(WORKSPACE_ROOT, "packages"), pkg)) continue
    walk(
      path.join(WORKSPACE_ROOT, "packages", pkg.name, "plugin", "skills"),
      "packages/" + pkg.name + "/plugin/skills",
      false,
    )
  }
  return [...new Set(found)].sort()
}

// Scan roots, derived from what actually ships (review O3):
// - the npm payload: root package.json "files" (bin, postinstall.mjs,
//   script/qa, packages/shared-skills, packages/omo-codex plugin+scripts,
//   lsp-core src, component dists, ...);
// - the omo binary payload: packages/omo-native/package.json "files"
//   (bin, plugin) plus its root *.ts compile inputs, which
//   script/build-omo-binary.ts compiles into the omo binary;
// - every package's src/ and plugin/ trees, the inputs of the dist build.
export function shippedRootEntries(): string[] {
  const roots = new Set<string>()
  const readFilesField = (manifest: string, prefix: string) => {
    const parsed = JSON.parse(readFileSync(path.join(WORKSPACE_ROOT, manifest), "utf8")) as { files?: string[] }
    for (const entry of parsed.files ?? []) roots.add(prefix + entry)
  }
  readFilesField("package.json", "")
  readFilesField("packages/omo-native/package.json", "packages/omo-native/")
  for (const entry of readdirSync(path.join(WORKSPACE_ROOT, "packages"), { withFileTypes: true })) {
    if (!entry.isDirectory()) continue
    roots.add("packages/" + entry.name + "/src")
    roots.add("packages/" + entry.name + "/plugin")
  }
  for (const tracked of listTrackedFiles()) {
    if (/^packages\/omo-native\/[^/]+\.(ts|tsx|js|mjs|cjs)$/.test(tracked)) roots.add(tracked)
  }
  return [...roots].sort()
}

function isUnderRoots(relativePath: string, roots: string[]): boolean {
  return roots.some((entry) => relativePath === entry || relativePath.startsWith(entry + "/"))
}

// Tracked files only (review O1): install and build output (node_modules,
// dist, gitignored bundles) never enter the scan, so the verdict cannot
// depend on whether a build ran. The omowright built runtimes are the one
// deliberate exception: they are probed and scanned when present, and in
// CI the probe also fails when a known runtime is missing or a staged
// runtime file is unlisted (review B4).
export function collectShippedSourceFiles(): string[] {
  const roots = shippedRootEntries()
  const files = listTrackedFiles().filter(
    (file) => isScannedSourceFile(file) && !THIRD_PARTY_EXCLUDED_BUNDLES.includes(file) && isUnderRoots(file, roots),
  )
  const probe = evaluateBuiltRuntimeProbe({
    known: KNOWN_BUILT_RUNTIMES,
    present: (runtime) => readSourceFile(path.join(WORKSPACE_ROOT, runtime)) !== null,
    discovered: discoverPluginBuiltRuntimes(),
    ci: process.env.CI,
  })
  const generated = discoverGeneratedOutputs()
  const failures = [
    ...probe.failures,
    ...evaluateGeneratedOutputProbe({
      requirements: generatedOutputScanRequirements(),
      discovered: generated,
      ci: process.env.CI,
    }),
  ]
  if (failures.length > 0) {
    throw new Error(failures.join("\n"))
  }
  files.push(...generated)
  for (const runtime of probe.scanned) {
    if (isScannedSourceFile(runtime)) files.push(runtime)
  }
  return [...new Set(files)].sort()
}
