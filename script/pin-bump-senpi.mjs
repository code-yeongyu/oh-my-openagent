#!/usr/bin/env node
/**
 * The single Senpi pin-bump transaction. It updates every workspace manifest, refreshes bun.lock,
 * builds the installed plugin, records runtime-build.json from Senpi's own runtime manifest, re-records
 * the EQ/sdk goldens, and runs the freshness gate before a caller pushes the branch.
 * REG-016: never split the pin, runtime id, and golden updates into separate PRs.
 */
import { execFileSync } from "node:child_process"
import { readFileSync, realpathSync, writeFileSync } from "node:fs"
import { isAbsolute, join, relative } from "node:path"
import { readRuntimeBuildId } from "../packages/omo-senpi/scripts/qa/fused-equivalence-support.mjs"

const SENPI = "@code-yeongyu/senpi"
const CALVER = /^\d{4}\.\d{1,2}\.\d{1,2}(?:-\d+)?$/
const GOLDEN = "packages/omo-senpi/scripts/qa/fused-equivalence-golden/runtime-build.json"

export function updatePinManifestText(text, version) {
  const json = JSON.parse(text)
  let found = false
  let changed = false
  for (const section of ["dependencies", "devDependencies", "peerDependencies", "optionalDependencies"]) {
    const value = json[section]?.[SENPI]
    if (typeof value === "string" && CALVER.test(value)) {
      found = true
      if (value === version) continue
      json[section][SENPI] = version
      changed = true
    }
  }
  // The bot checks out an already-pinned PR. A no-op edit still needs the recording and freshness steps.
  if (!found) return undefined
  return changed ? `${JSON.stringify(json, null, 2)}\n` : text
}

export function writeRuntimeBuildGolden(
  root,
  version,
  packageDir = join(root, "node_modules", "@code-yeongyu", "senpi"),
) {
  const buildId = readRuntimeBuildId(packageDir)
  if (buildId === undefined) throw new Error(`installed ${SENPI} has no runtime build id: ${packageDir}`)
  const path = join(root, GOLDEN)
  writeFileSync(path, `${JSON.stringify({ senpi: version, buildId }, null, 1)}\n`)
  return { path, buildId }
}

function run(command, args, cwd) {
  execFileSync(command, args, { cwd, stdio: "inherit" })
}

/**
 * Reconcile node_modules with the committed bun.lock before any golden is read or recorded.
 * --force is intentional: Bun otherwise considers an existing package directory satisfied even
 * when a pin bump changed the lockfile underneath it (REG-016).
 */
export function isInstalledPathInsideRoot(root, installedPath) {
  const rel = relative(realpathSync(root), realpathSync(installedPath))
  return rel !== "" && !rel.startsWith("..") && !isAbsolute(rel)
}

export function installCommittedSenpi(root, version) {
  run("bun", ["install", "--frozen-lockfile", "--force", "--ignore-scripts"], root)
  const installedPath = join(root, "node_modules", "@code-yeongyu", "senpi", "package.json")
  let installed
  try {
    installed = JSON.parse(readFileSync(installedPath, "utf8"))
  } catch (error) {
    throw new Error(`frozen install did not materialize ${SENPI}: ${installedPath}`, { cause: error })
  }
  if (installed.version !== version)
    throw new Error(`frozen install resolved ${SENPI}@${installed.version}; lockfile requires ${SENPI}@${version}`)
  const insideRoot = isInstalledPathInsideRoot(root, installedPath)
  if (!insideRoot) assertSenpiLockIntegrity(root, version)
  assertSingleSenpiAiVersion(root, version)
  return installedPath
}

export function assertSingleSenpiAiVersion(root, expectedVersion) {
  const lock = readFileSync(join(root, "bun.lock"), "utf8")
  const versions = new Set(
    [
      ...lock.matchAll(/"(?:@code-yeongyu\/senpi-ai|@earendil-works\/pi-ai)": \["@code-yeongyu\/senpi-ai@([^"\]]+)/g),
    ].map((match) => match[1]),
  )
  if (versions.size > 1 || (versions.size === 1 && !versions.has(expectedVersion))) {
    throw new Error(
      `bun.lock has mismatched @code-yeongyu/senpi-ai versions: ${[...versions].sort().join(", ") || "none"}; expected ${expectedVersion}`,
    )
  }
}

export function assertSenpiLockIntegrity(root, version) {
  const lock = readFileSync(join(root, "bun.lock"), "utf8")
  const entry = lock.match(
    new RegExp(String.raw`"${SENPI.replace("/", "\\/")}"\s*:\s*\[[^\n]*${version.replaceAll(".", "\\.")}[^\n]*\]`),
  )?.[0]
  if (!entry) throw new Error(`bun.lock has no entry for ${SENPI}@${version}`)
  if (!/sha512-[A-Za-z0-9+/=]+/.test(entry)) throw new Error(`bun.lock has no integrity for ${SENPI}@${version}`)
  return entry
}

function pinBump(root, version) {
  if (!CALVER.test(version)) throw new Error(`invalid Senpi CalVer: ${version}`)
  const harness = process.env.SENPI_EQ_REPO
  const lsp = process.env.SENPI_EQ_LSP_DIR
  const evidence = process.env.SENPI_EQ_EVIDENCE_DIR
  if (!harness || !lsp || !evidence)
    throw new Error("SENPI_EQ_REPO, SENPI_EQ_LSP_DIR and SENPI_EQ_EVIDENCE_DIR are required")
  const files = execFileSync("git", ["ls-files", "**/package.json", "package.json"], { cwd: root, encoding: "utf8" })
    .trim()
    .split("\n")
    .filter(Boolean)
  let manifests = 0
  for (const relative of files) {
    const path = join(root, relative)
    const before = readFileSync(path, "utf8")
    const after = updatePinManifestText(before, version)
    if (after === undefined) continue
    manifests++
    if (after !== before) writeFileSync(path, after)
  }
  if (manifests === 0) throw new Error(`no ${SENPI} CalVer pin found`)
  run("bun", ["install", "--lockfile-only"], root)
  run("bun", ["install", "--frozen-lockfile", "--ignore-scripts"], root)
  run("bun", ["run", "build:senpi-plugin"], root)
  // Re-run against the committed lockfile immediately before reading runtime-build.json. The
  // first install may have reused a stale tree; this one is forced and version-checked.
  installCommittedSenpi(root, version)
  const record = writeRuntimeBuildGolden(root, version)
  run(
    "node",
    [
      "packages/omo-senpi/scripts/qa/fused-equivalence-e2e.mjs",
      "--record",
      "--repeat",
      "2",
      "--placement",
      "fused",
      "--senpi-repo",
      harness,
      "--lsp-dir",
      lsp,
      "--evidence-dir",
      evidence,
    ],
    root,
  )
  run("bun", ["script/sdk-parity/scenario-run.ts", "--out", "script/sdk-parity/goldens.json"], root)
  run("bun", ["test", "packages/omo-senpi/scripts/qa/fused-equivalence-golden-freshness.test.mjs"], root)
  return { manifests, ...record }
}

if (import.meta.main) {
  const [version] = process.argv.slice(2)
  if (!version) throw new Error("usage: node script/pin-bump-senpi.mjs <YYYY.M.D[-n]>")
  const root = execFileSync("git", ["rev-parse", "--show-toplevel"], { encoding: "utf8" }).trim()
  console.log(JSON.stringify(pinBump(root, version)))
}
