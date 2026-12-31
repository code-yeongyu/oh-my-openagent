#!/usr/bin/env node
/**
 * The single Senpi pin-bump transaction. It updates the engine and the packages released with it in every workspace
 * manifest, refreshes bun.lock against npm, records the bundled shell's files, regenerates the committed bundles, records runtime-build.json from
 * Senpi's own runtime manifest, re-records the EQ/sdk goldens, and runs the freshness gate before a caller pushes the branch.
 * REG-016: never split the pin, runtime id, and golden updates into separate PRs.
 */
import { execFileSync } from "node:child_process"
import { createHash } from "node:crypto"
import {
  existsSync,
  lstatSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  renameSync,
  rmSync,
  writeFileSync,
} from "node:fs"
import { tmpdir } from "node:os"
import { basename, isAbsolute, join, relative, sep } from "node:path"
import { readRuntimeBuildId } from "../packages/omo-senpi/scripts/qa/fused-equivalence-support.mjs"

const SENPI = "@code-yeongyu/senpi"
const CALVER = /^\d{4}\.\d{1,2}\.\d{1,2}(?:-\d+)?$/
// The packages released together with the engine: `@code-yeongyu/senpi`, its `senpi-*` siblings and the names they
// are aliased to. senpi-task names the TUI peer by its upstream name with the engine's version.
const FAMILY = /^@code-yeongyu\/senpi(?:-[a-z0-9-]+)?$/
const FAMILY_ALIAS = /^npm:(@code-yeongyu\/senpi(?:-[a-z0-9-]+)?)@(.+)$/
const TUI_PEER = "@earendil-works/pi-tui"
const GOLDEN = "packages/omo-senpi/scripts/qa/fused-equivalence-golden/runtime-build.json"
const SHELL_FIXTURE = "script/release-binary-shell-fixture.json"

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
  // The bundled shell packages have versions of their own (1.1.0) and are checked as well. Only a local workspace is not on npm.
  const entries = senpiLockEntries(readFileSync(join(root, "bun.lock"), "utf8")).filter(
    ({ version }) => !version.startsWith("workspace:"),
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

/**
 * The digests of the shell packages a Windows release embeds, taken from npm's files at the version the pinned Senpi depends
 * on. The build refuses a fixture that names another version, but only a Windows build looks (#18321). bun.lock's checksums
 * have to be npm's before this runs (assertPublishedIntegrity).
 */
export function writeShellFixture(root, unpack = unpackPublished) {
  const path = join(root, SHELL_FIXTURE)
  const senpi = JSON.parse(readFileSync(join(root, "node_modules", "@code-yeongyu", "senpi", "package.json"), "utf8"))
  const shells = Object.keys(senpi.optionalDependencies ?? {}).filter((name) => name.startsWith(`${SENPI}-shell-`))
  if (!existsSync(path)) {
    if (shells.length === 0) return undefined
    throw new Error(`${SHELL_FIXTURE} is missing, but the pinned ${SENPI} depends on ${shells.join(", ")}`)
  }
  const fixture = JSON.parse(readFileSync(path, "utf8"))
  const lock = senpiLockEntries(readFileSync(join(root, "bun.lock"), "utf8"))
  const versions = new Set()
  const packages = new Map()
  for (const target of Object.values(fixture.targets)) {
    const name = `@code-yeongyu/senpi-shell-${target.host}`
    const version = senpi.optionalDependencies?.[name]
    if (version === undefined) throw new Error(`the pinned ${SENPI} does not depend on ${name}`)
    versions.add(version)
    if (!packages.has(name)) {
      const integrity = lock.find((entry) => entry.name === name && entry.version === version)?.integrity
      if (!integrity) throw new Error(`bun.lock has no integrity for ${name}@${version}`)
      const directory = mkdtempSync(join(tmpdir(), "senpi-shell-"))
      try {
        packages.set(name, packageDigests(unpack(name, version, integrity, directory)))
      } finally {
        rmSync(directory, { recursive: true, force: true })
      }
    }
    target.files = promisedDigests(name, Object.keys(target.files), packages.get(name))
  }
  if (versions.size !== 1)
    throw new Error(`the bundled shell packages have different versions: ${[...versions].join(", ")}`)
  fixture.version = [...versions][0]
  // Renamed into place, so that a failed write leaves the old promise and never half of a new one.
  writeFileSync(`${path}.new`, `${JSON.stringify(fixture, null, 2)}\n`)
  renameSync(`${path}.new`, path)
  return fixture.version
}

/** Every file of an unpacked package except its package.json, by its path there. A link, hard or symbolic, and a device are refused. */
function packageDigests(directory) {
  const digests = new Map()
  for (const entry of readdirSync(directory, { recursive: true, withFileTypes: true })) {
    if (entry.isDirectory()) continue
    const path = join(entry.parentPath, entry.name)
    // Only the separator of this system: elsewhere a backslash is part of a file's name, which no promised file has.
    const name = relative(directory, path).split(sep).join("/")
    if (!entry.isFile() || lstatSync(path).nlink > 1)
      throw new Error(`the shell package has ${name}, which is not a plain file`)
    const bytes = readFileSync(path)
    if (name !== "package.json")
      digests.set(name, { sha256: createHash("sha256").update(bytes).digest("hex"), size: bytes.length })
  }
  return digests
}

/** The release embeds exactly the promised files, so a package that ships more or fewer needs a person to look. */
function promisedDigests(name, files, digests) {
  const differing = [
    ...files.filter((file) => !digests.has(file)).map((file) => `${file} is missing`),
    ...[...digests.keys()].filter((file) => !files.includes(file)).map((file) => `${file} is new`),
  ]
  if (differing.length > 0) throw new Error(`${name} has other files than ${SHELL_FIXTURE}: ${differing.join(", ")}`)
  return Object.fromEntries(files.map((file) => [file, digests.get(file)]))
}

function unpackPublished(name, version, integrity, directory) {
  execFileSync("npm", ["pack", `${name}@${version}`, "--silent", "--pack-destination", directory], { stdio: "ignore" })
  const tarball = readdirSync(directory).find((file) => file.endsWith(".tgz"))
  if (tarball === undefined) throw new Error(`npm pack produced no tarball for ${name}@${version}`)
  return unpackVerified(join(directory, tarball), integrity, directory)
}

/** Unpacks an npm tarball whose bytes have the checksum bun.lock names. */
export function unpackVerified(tarball, integrity, directory) {
  const actual = `sha512-${createHash("sha512").update(readFileSync(tarball)).digest("base64")}`
  if (actual !== integrity) throw new Error(`${basename(tarball)} has another checksum than bun.lock: ${actual}`)
  execFileSync("tar", ["-xzf", tarball, "-C", directory])
  return join(directory, "package")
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
  writeShellFixture(root)
  run("bun", ["script/regenerate-generated.ts", "--write"], root)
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
  run("bun", ["run", "bundle-inputs:check"], root)
  return { manifests, ...record }
}

if (import.meta.main) {
  const [version] = process.argv.slice(2)
  if (!version) throw new Error("usage: node script/pin-bump-senpi.mjs <YYYY.M.D[-n]>")
  const root = execFileSync("git", ["rev-parse", "--show-toplevel"], { encoding: "utf8" }).trim()
  console.log(JSON.stringify(await pinBump(root, version)))
}
