#!/usr/bin/env node
/**
 * The single Senpi pin-bump transaction. It updates the engine and the packages released with it in every workspace
 * manifest, refreshes bun.lock against npm, regenerates tracked artifacts, builds the Senpi plugin, and records
 * runtime-build.json and the EQ/sdk goldens. It verifies freshness before a caller pushes the branch.
 * REG-016: never split the pin, runtime id, and golden updates into separate PRs.
 */
import { execFileSync } from "node:child_process"
import { mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { isAbsolute, join, relative } from "node:path"
import { readRuntimeBuildId } from "../packages/omo-senpi/scripts/qa/fused-equivalence-support.mjs"

const SENPI = "@code-yeongyu/senpi"
const CALVER = /^\d{4}\.\d{1,2}\.\d{1,2}(?:-\d+)?$/
// The packages released together with the engine: `@code-yeongyu/senpi`, its `senpi-*` siblings and the names they
// are aliased to. senpi-task names the TUI peer by its upstream name with the engine's version.
const FAMILY = /^@code-yeongyu\/senpi(?:-[a-z0-9-]+)?$/
const FAMILY_ALIAS = /^npm:(@code-yeongyu\/senpi(?:-[a-z0-9-]+)?)@(.+)$/
const TUI_PEER = "@earendil-works/pi-tui"
const GOLDEN = "packages/omo-senpi/scripts/qa/fused-equivalence-golden/runtime-build.json"

/** `value` at `version`, or undefined when it is not an exact pin of the engine's family. */
function movedPin(name, value, version) {
  const [, aliased, aliasedVersion] = FAMILY_ALIAS.exec(value) ?? []
  if (aliased !== undefined) return CALVER.test(aliasedVersion) ? `npm:${aliased}@${version}` : undefined
  return (FAMILY.test(name) || name === TUI_PEER) && CALVER.test(value) ? version : undefined
}

export function updatePinManifestText(text, version) {
  const json = JSON.parse(text)
  let found = false
  let changed = false
  for (const section of ["dependencies", "devDependencies", "peerDependencies", "optionalDependencies"]) {
    for (const [name, value] of Object.entries(json[section] ?? {})) {
      const moved = movedPin(name, value, version)
      if (moved === undefined) continue
      found = true
      if (moved === value) continue
      json[section][name] = moved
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

function run(command, args, cwd, env = {}) {
  execFileSync(command, args, { cwd, stdio: "inherit", env: { ...process.env, ...env } })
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
  assertSingleSenpiVersion(root, version)
  return installedPath
}

/** The resolved packages of the family in bun.lock: name, version and integrity, whatever key they are installed under. */
function senpiLockEntries(lock) {
  return [
    ...lock.matchAll(/^ *"[^"]+": \["(@code-yeongyu\/senpi(?:-[a-z0-9-]+)?)@([^"]+)".*?(?:"(sha512-[^"]+)")?\],?$/gm),
  ].map(([, name, version, integrity]) => ({ name, version, integrity }))
}

export function assertSingleSenpiVersion(root, expectedVersion) {
  const stale = senpiLockEntries(readFileSync(join(root, "bun.lock"), "utf8")).filter(
    ({ version }) => CALVER.test(version) && version !== expectedVersion,
  )
  if (stale.length === 0) return
  const names = [...new Set(stale.map(({ name, version }) => `${name}@${version}`))].sort().join(", ")
  throw new Error(`bun.lock has mismatched Senpi versions: ${names}; expected ${expectedVersion}`)
}

/** A stale cache can put an old tarball's hash into the lockfile, which then fails every clean install (#17491). */
export async function assertPublishedIntegrity(root, published = publishedIntegrity) {
  const entries = senpiLockEntries(readFileSync(join(root, "bun.lock"), "utf8")).filter(({ version }) =>
    CALVER.test(version),
  )
  const wrong = await Promise.all(
    entries.map(async ({ name, version, integrity }) =>
      integrity === (await published(name, version)) ? [] : [`${name}@${version}`],
    ),
  )
  const names = [...new Set(wrong.flat())].sort()
  if (names.length > 0) throw new Error(`bun.lock has another integrity than npm for ${names.join(", ")}`)
}

async function publishedIntegrity(name, version) {
  const response = await fetch(`https://registry.npmjs.org/${name.replace("/", "%2F")}/${version}`)
  if (!response.ok) throw new Error(`npm answered ${response.status} for ${name}@${version}`)
  return (await response.json()).dist.integrity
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

async function pinBump(root, version) {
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
  // An empty cache, so that neither the lockfile nor the install can take a tarball npm no longer serves.
  const cache = mkdtempSync(join(tmpdir(), "senpi-pin-cache-"))
  try {
    run("bun", ["install", "--lockfile-only"], root, { BUN_INSTALL_CACHE_DIR: cache })
    assertSingleSenpiVersion(root, version)
    await assertPublishedIntegrity(root)
    run("bun", ["install", "--frozen-lockfile", "--ignore-scripts"], root, { BUN_INSTALL_CACHE_DIR: cache })
  } finally {
    rmSync(cache, { recursive: true, force: true })
  }
  run("bun", ["script/regenerate-generated.ts", "--write"], root)
  // The first install may have reused a stale tree; this one is forced and version-checked.
  installCommittedSenpi(root, version)
  // EQ needs the staged plugin and its runtimes, which the tracked-artifact ratchet no longer builds.
  run("bun", ["run", "build:senpi-plugin"], root)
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
  const traceDir = mkdtempSync(join(tmpdir(), "senpi-pin-bundle-inputs-"))
  try {
    // Tracing itself checks the Senpi extension and installer and builds the Codex installer in scratch space.
    run("bun", ["run", "bundle-inputs", "--output", join(traceDir, "bundle-inputs.json")], root)
  } finally {
    rmSync(traceDir, { recursive: true, force: true })
  }
  return { manifests, ...record }
}

if (import.meta.main) {
  const [version] = process.argv.slice(2)
  if (!version) throw new Error("usage: node script/pin-bump-senpi.mjs <YYYY.M.D[-n]>")
  const root = execFileSync("git", ["rev-parse", "--show-toplevel"], { encoding: "utf8" }).trim()
  console.log(JSON.stringify(await pinBump(root, version)))
}
