#!/usr/bin/env node

import { execFileSync } from "node:child_process"
import { existsSync, readFileSync, statSync } from "node:fs"
import { dirname, posix, resolve } from "node:path"
import { fileURLToPath } from "node:url"

import { npmSpawnOptions } from "./npm-invocation.mjs"

const scriptDir = dirname(fileURLToPath(import.meta.url))
const repoRoot = resolve(scriptDir, "..")
const pkgDir = resolve(repoRoot, "packages", "omo-native")

const REQUIRED_ARTIFACTS = [
  "bin/omo.js",
  "plugin/package.json",
  "plugin/CHANGELOG.md",
  "plugin/extensions/omo.js",
  // The session gateway's SQLite store runs as a worker thread started from this sidecar beside omo.js.
  "plugin/extensions/gateway-store-worker.mjs",
  "plugin/extensions/omo-memory-sync-rpc.js",
  // Both inline the macOS sign-in store, which finds the keychain helper two levels up (#11262).
  "plugin/extensions/omo-device-account.js",
  "plugin/extensions/omo-feedback.js",
  // The installer requires the skill of the computer eval binding, also where that is switched off.
  "plugin/extensions/computer-use/SKILL.md",
  // Credential-gated skill: not under plugin/skills (never eager-loaded) but the bundled x-search
  // component resolves ../skills-conditional/x-search/SKILL.md, so the payload must ship it.
  "plugin/skills-conditional/x-search/SKILL.md",
  // The github-cli-reminder component points agents that run gh at this skill (#16602).
  "plugin/skills/github/SKILL.md",
  "plugin/runtime/lsp-daemon/dist/cli.js",
  "plugin/runtime/ast-grep-mcp/cli.js",
  "plugin/runtime/dag/sdk.js",
  "plugin/runtime/agent-toolkit-sdk/sdk.js",
  // Eval cells import the fleet SDK from OMO_BUNSHIN_TS_SDK_ROOT; the installer requires it too.
  "plugin/runtime/bunshin-ts/sdk.js",
  // omo thread and omo daemon adopt import it (bin/lib/thread.js).
  "plugin/runtime/thread-sdk/sdk.js",
  "plugin/runtime/remote-sdk/sdk.js",
  // Eval cells and seat tools import the omo SDK from the installed plugin root.
  "plugin/runtime/omo-sdk/sdk.js",
  // The SDK runtime files' build stamp; it also lists the chunks the files share (#15857), each required below.
  "plugin/runtime/omo-sdk/stamp.json",
  // omo doctor / omo setup classify task-category coverage through it (bin/lib/category-coverage.js).
  "plugin/runtime/category-coverage/index.js",
  // That bundle inlines the computer-use doctor, which reads the prelude assets from beside itself (#9193).
  "plugin/runtime/category-coverage/assets.generated.json",
  // omo daemon resolves its settings (task.host_engine_policy and task.host_idle_exit_ms) through the config
  // loader with it (bin/lib/daemon-config.js).
  "plugin/runtime/task-config/index.js",
]

// The signed keychain helper (#11262) exists only in the release lane, which builds it on macOS
// (publish.yml passes --release); PR CI packs omo-ai on Linux without it. npm pack lists paths
// only, so its execute bit is read from the file system.
const RELEASE_EXECUTABLE_ARTIFACTS = ["bin/darwin/omo-keychain"]
// The checksums of the macOS computer engine's archives, without which an npm install cannot download one.
const RELEASE_ARTIFACTS = ["bin/computer-engine.json"]
const releaseMode = process.argv.slice(2).includes("--release")

// A bundle that reads `join(dirname(fileURLToPath(import.meta.url)), "<file>")` needs <file> packed
// next to it; minified bundles keep this shape with renamed helpers, so the helper names are not matched.
const SIBLING_ASSET_READ_RE = /import\.meta\.url\s*\)\s*\)\s*,\s*["']([\w.-]+\.[A-Za-z]\w*)["']/g
const BUNDLE_PATH_RE = /\.m?js$/

const MIN_SKILL_COUNT = 18
const SKILL_PATH_RE = /^plugin\/skills\/[^/]+\/SKILL\.md$/

const FORBIDDEN_RULES = [
  { name: "nested node_modules", matches: (path) => path.includes("node_modules/") },
  { name: "source directory", matches: (path) => path.startsWith("src/") },
  { name: "test directory", matches: (path) => path.startsWith("test/") },
  { name: "test file", matches: (path) => path.includes(".test.") },
  // The commit a checkout build was made from (#13232): a published package has no checkout to compare it with.
  { name: "checkout build stamp", matches: (path) => path === "plugin/.build-stamp" },
]

// 31 MiB since 5.1.91: 5.1.90 shipped 29,303,131 B; dev added +2.48 MB of shipped SDK surface (omo-ai/sdk #15641 with
// its declarations, the account, sign-in, config and custody runtime files of the A1 stack and #15449) after both SDK
// bundles went fully minified, which leaves the release payload at ~30.2 MiB. Back to 30 MiB with #15857: the seven SDK
// runtime files are one --splitting build that ships what they share once (runtime/omo-sdk 2.41 MB -> 1.14 MB).
const MAX_UNPACKED_MIB = 30
const MAX_UNPACKED_SIZE = MAX_UNPACKED_MIB * 1024 * 1024

const MAX_REPORTED_OFFENDERS = 50

function packedPaths() {
  const raw = execFileSync("npm", ["pack", "--dry-run", "--json", "--ignore-scripts"], {
    cwd: pkgDir,
    encoding: "utf8",
    maxBuffer: 64 * 1024 * 1024,
    stdio: ["ignore", "pipe", "inherit"],
    ...npmSpawnOptions(),
  })
  const [result] = JSON.parse(raw)
  if (!result) return { paths: [], sizes: new Map(), unpackedSize: 0 }
  return {
    paths: result.files.map((file) => file.path),
    sizes: new Map(result.files.map((file) => [file.path, file.size])),
    unpackedSize: result.unpackedSize ?? 0,
  }
}

const errors = []
let paths = []
let sizes = new Map()
let unpackedSize = 0

try {
  if (!existsSync(pkgDir)) {
    throw new Error(`package directory not found: ${pkgDir}`)
  }
  if (!existsSync(resolve(pkgDir, "package.json"))) {
    throw new Error(`package.json not found in ${pkgDir}`)
  }
  ;({ paths, sizes, unpackedSize } = packedPaths())
} catch (err) {
  errors.push(`npm pack failed: ${err.message}`)
}

const pathSet = new Set(paths)

for (const artifact of REQUIRED_ARTIFACTS) {
  if (!pathSet.has(artifact)) {
    errors.push(`missing artifact: ${artifact}`)
  } else if (sizes.get(artifact) === 0) {
    // A build step that wrote nothing still leaves the path in the pack list.
    errors.push(`empty artifact: ${artifact}`)
  }
}

// The chunks the SDK runtime files share (#15857) are named by their build, so the packed stamp.json lists them; each
// one must be packed and non-empty, like a fixed artifact.
const SDK_STAMP = "plugin/runtime/omo-sdk/stamp.json"
const SDK_CHUNK_NAME = /^chunk-[a-z0-9]+-[A-Za-z0-9_-]{16}\.js$/
if (pathSet.has(SDK_STAMP)) {
  let chunks = []
  try {
    chunks = JSON.parse(readFileSync(resolve(pkgDir, SDK_STAMP), "utf8")).chunks
  } catch (err) {
    errors.push(`unreadable ${SDK_STAMP}: ${err.message}`)
  }
  if (!Array.isArray(chunks)) errors.push(`${SDK_STAMP} lists no chunks`)
  for (const name of Array.isArray(chunks) ? chunks : []) {
    const chunk = posix.join(posix.dirname(SDK_STAMP), String(name))
    if (typeof name !== "string" || !SDK_CHUNK_NAME.test(name)) errors.push(`${SDK_STAMP} names ${String(name)}`)
    else if (!pathSet.has(chunk)) errors.push(`missing artifact: ${chunk}`)
    else if (sizes.get(chunk) === 0) errors.push(`empty artifact: ${chunk}`)
  }
}

for (const artifact of releaseMode ? RELEASE_ARTIFACTS : []) {
  if (!pathSet.has(artifact)) errors.push(`missing artifact: ${artifact}`)
  else if (sizes.get(artifact) === 0) errors.push(`empty artifact: ${artifact}`)
}

for (const artifact of releaseMode ? RELEASE_EXECUTABLE_ARTIFACTS : []) {
  if (!pathSet.has(artifact)) {
    errors.push(`missing artifact: ${artifact}`)
  } else if (sizes.get(artifact) === 0) {
    errors.push(`empty artifact: ${artifact}`)
  } else if ((statSync(resolve(pkgDir, artifact)).mode & 0o100) === 0) {
    errors.push(`not executable (u+x): ${artifact}`)
  }
}

for (const path of paths.filter((p) => BUNDLE_PATH_RE.test(p))) {
  const source = readFileSync(resolve(pkgDir, path), "utf8")
  for (const asset of new Set(Array.from(source.matchAll(SIBLING_ASSET_READ_RE), (match) => match[1]))) {
    const sibling = posix.join(posix.dirname(path), asset)
    if (!pathSet.has(sibling)) {
      errors.push(`missing sibling asset: ${path} reads ${sibling}, which is not packed`)
    }
  }
}

const skillCount = paths.filter((p) => SKILL_PATH_RE.test(p)).length
if (skillCount < MIN_SKILL_COUNT) {
  errors.push(`missing: expected >= ${MIN_SKILL_COUNT} skill files (plugin/skills/*/SKILL.md), found ${skillCount}`)
}

if (paths.length > 0) {
  const offenders = paths.flatMap((path) => {
    const rule = FORBIDDEN_RULES.find((candidate) => candidate.matches(path))
    return rule ? [`${rule.name}: ${path}`] : []
  })

  if (offenders.length > 0) {
    errors.push(`forbidden paths (${offenders.length} offending path(s)):`)
    for (const line of offenders.slice(0, MAX_REPORTED_OFFENDERS)) {
      errors.push(`  ${line}`)
    }
    if (offenders.length > MAX_REPORTED_OFFENDERS) {
      errors.push(`  ... and ${offenders.length - MAX_REPORTED_OFFENDERS} more`)
    }
  }

  if (unpackedSize >= MAX_UNPACKED_SIZE) {
    errors.push(
      `unpacked size ${unpackedSize} bytes exceeds limit ${MAX_UNPACKED_SIZE} bytes (${MAX_UNPACKED_MIB} MiB)`,
    )
  }
}

if (errors.length > 0) {
  console.error(`omo-ai payload verification FAILED (${errors.length} issue(s)):`)
  for (const line of errors) {
    console.error(`  ${line}`)
  }
  process.exit(1)
}

console.log(`omo-ai payload verification OK (${paths.length} packed paths, 0 offenders, ${unpackedSize} bytes)`)
