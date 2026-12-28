import { closeSync, lstatSync, openSync, readFileSync, readSync, realpathSync, statSync } from "node:fs"
import { omoHomeDir, userHomeDir } from "./agent-dir.js"
import { delimiter, dirname, isAbsolute, join, normalize, win32 } from "node:path"
import { parseJsonc } from "./jsonc.js"
import { releaseChannel } from "./package-paths.js"
import { opencodeConfigSources } from "./setup-opencode-assets.js"
import { openCodeRoutingGap, openCodeRoutingNotice, readEditionRouting } from "./setup-opencode-models.js"
import { standaloneBinaryVersion } from "./standalone-binary.js"
import { finding } from "./diagnostics-findings.js"

// Migration leftovers from the OpenCode edition, reported and never touched: another `omo` ahead of
// omo-ai's on PATH, the legacy package still installed globally, and the OpenCode plugin still
// registered. The owner rules mirror packages/omo-opencode/src/cli/install-native/legacy-omo-bin.ts,
// which this package cannot import.

const NATIVE_PACKAGE = "omo-ai"
const LEGACY_PACKAGES = ["oh-my-openagent", "oh-my-opencode"]
// The native installer repairs an `omo` owned by any of these, so the fix it names works for them.
const REPAIRABLE_BIN_OWNERS = [...LEGACY_PACKAGES, "lazycodex"]
// The installer that repairs it is published on the same channel as this build. Resolved when a line
// is formatted, never at import: the compiled omo binary imports this module before first-run
// provisioning, when no package manifest is readable yet (#8891).
function repairCommand() {
  return `bunx ${releaseChannel() === "beta" ? "oh-my-openagent@beta" : "oh-my-openagent"} install --platform=native`
}

const CODEX_LIGHT_WRAPPER_MARKER = "# OMO_GENERATED_RUNTIME_WRAPPER"
// The Windows `.cmd` wrapper writes `rem OMO_GENERATED_RUNTIME_WRAPPER` instead, so it never
// matches this marker and broken detection does not run for `.cmd` files (pre-existing limit).
const CODEX_LIGHT_CACHE_VERSION = /[\\/]plugins[\\/]cache[\\/]sisyphuslabs[\\/]omo[\\/]([^\\/"'\s]+)[\\/]/
const WINDOWS_BIN_SUFFIXES = ["", ".cmd", ".ps1", ".exe"]
const OWNER_WALK_UP_LIMIT = 6
const SHIM_READ_LIMIT = 8192
// OpenCode's TUI plugins live beside its server config, in every user-scope config directory.
const TUI_CONFIG_FILES = ["tui.json", "tui.jsonc"]

/** Every location the checks read, derived only from the injected env, platform and home. */
export function resolveMigrationEnvironment({ env, platform, homeDir }) {
  const isWindows = platform === "win32"
  const pathValue = env.PATH ?? env.Path ?? ""
  // Only global bin dirs: a relative entry or a project's node_modules/.bin (which npx/bunx put on
  // PATH) holds a project dependency, not a global `omo`.
  const pathDirectories = pathValue
    .split(isWindows ? ";" : delimiter)
    .map((entry) => entry.trim())
    .filter((entry) => (isWindows ? win32.isAbsolute(entry) : isAbsolute(entry)))
    .filter((entry) => !/(?:^|[\\/])node_modules[\\/]\.bin[\\/]?$/.test(entry))
  const npmPrefixes = [env.npm_config_prefix, env.NPM_CONFIG_PREFIX, npmrcPrefix(homeDir)].filter(
    (prefix) => typeof prefix === "string" && prefix !== "",
  )
  // Global bins live in <prefix>/bin on POSIX and in <prefix> itself on Windows, so every global bin
  // dir on PATH also names a candidate prefix.
  for (const directory of pathDirectories) npmPrefixes.push(isWindows ? directory : dirname(directory))
  const bunRoot = env.BUN_INSTALL ? env.BUN_INSTALL : join(homeDir, ".bun")
  const opencode = opencodeConfigSources(homeDir, env)
  const opencodeConfigFiles = [
    ...opencode.files,
    ...opencode.directories.flatMap((directory) => TUI_CONFIG_FILES.map((name) => join(directory, name))),
  ]
  return { isWindows, homeDir, pathDirectories, npmPrefixes, bunRoot, opencodeConfigFiles }
}

function npmrcPrefix(homeDir) {
  const npmrc = readWholeFile(join(homeDir, ".npmrc"))
  const value = npmrc?.match(/^\s*prefix\s*=\s*(.+?)\s*$/m)?.[1]
  if (value === undefined) return undefined
  return value.startsWith("~/") ? join(homeDir, value.slice(2)) : value
}

/** Every `omo` in the PATH dirs, in PATH order, classified by the package that owns it. */
export function scanOmoBins(environment) {
  const suffixes = environment.isWindows ? WINDOWS_BIN_SUFFIXES : [""]
  const seen = new Set()
  const entries = []
  for (const directory of environment.pathDirectories) {
    if (seen.has(directory)) continue
    seen.add(directory)
    const binPath = suffixes.map((suffix) => join(directory, `omo${suffix}`)).find(pathExists)
    if (binPath === undefined) continue
    const owner = resolveOwner(binPath)
    const kind = classify(owner)
    const standalone =
      kind === "foreign" ? standaloneBinaryVersion(binPath, environment.homeDir, environment.isWindows) : null
    const broken = standalone === null ? brokenLaunchTarget(binPath, owner, environment.homeDir) : undefined
    entries.push(
      standalone === null
        ? { binPath, directory, owner, kind, ...(broken === undefined ? {} : { broken }) }
        : { binPath, directory, owner: { name: STANDALONE_LABEL, version: standalone }, kind: "standalone" },
    )
  }
  return entries
}

const STANDALONE_LABEL = "standalone omo binary"
const isOmoInstall = (entry) => entry.kind === "native" || entry.kind === "standalone"

/** The entries a typed `omo` reaches before OmO's own (omo-ai or a standalone binary); all of them when neither is on PATH. */
export function shadowingOmoBins(entries) {
  const firstOmo = entries.findIndex(isOmoInstall)
  return (firstOmo < 0 ? entries : entries.slice(0, firstOmo)).filter((entry) => !isOmoInstall(entry))
}

/** omo-ai and standalone binaries on PATH, in PATH order; only the first one runs. */
export function omoInstallsOnPath(entries) {
  return entries.filter(isOmoInstall)
}

function classify(owner) {
  if (owner === null) return "foreign"
  if (owner.name === NATIVE_PACKAGE) return "native"
  return REPAIRABLE_BIN_OWNERS.includes(owner.name) ? "legacy" : "foreign"
}

// A dangling symlink still occupies the name, so presence is lstat, not whether the target resolves.
// A directory, FIFO or socket named `omo` is not a command the shell would run.
function pathExists(path) {
  try {
    const stats = lstatSync(path)
    return stats.isFile() || stats.isSymbolicLink()
  } catch {
    return false
  }
}

// A Codex Light wrapper launches a cached CLI through bun, with a node fallback when no bun
// is found; the cache path it names must exist, or the wrapper can never run. Returns the
// missing target, or undefined when the wrapper launches something that exists (or names no
// resolvable target).
function brokenLaunchTarget(binPath, owner, homeDir) {
  if (owner === null || owner.name !== "lazycodex") return undefined
  const shim = readFileHead(binPath, SHIM_READ_LIMIT)
  const target = shim === undefined ? null : codexLightCacheTarget(shim, homeDir)
  if (target === null) return undefined
  // The POSIX wrapper writes its target with forward slashes (toPosixPath), so
  // normalize the separators before reporting it: on Windows the broken line must
  // use backslashes like every other path in the report, or it never matches the
  // platform form the caller compares against (CI run 42027565394).
  const normalized = normalize(target)
  return pathExists(normalized) ? undefined : normalized
}

// The runtime target the Light generator writes into the wrapper: the `exec "$BUN_BINARY" ...`
// line (POSIX) or `"%BUN_BINARY%" ... %*` (Windows), the file the wrapper actually runs — the
// same lines packages/omo-opencode/src/cli/doctor/checks/codex-runtime-wrapper.ts already
// parses. The first quoted cache path in the file is the optional node fallback
// (dist/cli-node/index.js), not the runtime target, so reading it would flag a working wrapper
// broken and miss a wrapper that really fails. `~` and `$HOME` resolve against the home dir;
// anything else must already be absolute to be resolvable.
function codexLightCacheTarget(shim, homeDir) {
  const posix = shim.match(/exec "\$BUN_BINARY" "([^"]+)" "\$@"/)
  const windows = posix === null ? shim.match(/"%+BUN_BINARY%+"\s+"([^"]+)"\s+%+\*/) : null
  const raw = posix?.[1] ?? windows?.[1]
  if (raw === undefined) return null
  if (!/[\\/]plugins[\\/]cache[\\/]sisyphuslabs[\\/]omo[\\/]/.test(raw)) return null
  if (raw.startsWith("~/") || raw.startsWith("~\\")) return join(homeDir, raw.slice(2))
  if (raw.startsWith("$HOME/") || raw.startsWith("$HOME\\")) return join(homeDir, raw.slice(6))
  return isAbsolute(raw) || win32.isAbsolute(raw) ? raw : null
}

function resolveOwner(binPath) {
  const real = realPathOf(binPath)
  const fromLink = isInsideNodeModules(real) ? ownerOfFile(real) : null
  if (fromLink !== null) return fromLink
  const shim = readFileHead(binPath, SHIM_READ_LIMIT)
  if (shim?.includes(CODEX_LIGHT_WRAPPER_MARKER)) {
    const version = shim.match(CODEX_LIGHT_CACHE_VERSION)?.[1]
    if (version !== undefined) return { name: "lazycodex", version }
  }
  // Ownership comes from an installed package the shim or its Bun sidecar really launches, never text alone.
  const entries = [...(shim === undefined ? [] : shimEntryPaths(shim, dirname(binPath))), ...bunxEntryPaths(binPath)]
  for (const entry of entries) {
    if (!isInsideNodeModules(entry) || !pathExists(entry)) continue
    const owner = ownerOfFile(entry)
    if (owner !== null) return owner
  }
  return null
}

// A launcher names its entry absolutely (omo-ai's bun shim) or relative to itself (`%dp0%` in npm's
// `.cmd`, `$basedir` in the sh/.ps1 shims); any other relative path would resolve against the cwd.
function shimEntryPaths(shim, shimDirectory) {
  const paths = []
  for (const match of shim.matchAll(/(?<=["'])[^"'\n]*node_modules[\\/][^"'\n]*(?=["'])/g)) {
    const quoted = match[0]
    const relativeToShim = quoted.match(/^(?:%~?dp0%?|\$\{?basedir\}?)[\\/]?(.*)$/)?.[1]
    if (relativeToShim !== undefined) paths.push(join(shimDirectory, relativeToShim.replace(/\\/g, "/")))
    else if (isAbsolute(quoted)) paths.push(quoted)
  }
  return paths
}

// Bun's Windows bin is a copied `omo.exe` plus an `omo.bunx` sidecar: UTF-16LE, the target path up to
// a `"` and a NUL. Bun writes that path relative to the bin dir's parent (`..\node_modules\...` or
// `install\global\node_modules\...` from `~/.bun`), and its shim resolves it against that same dir.
function bunxEntryPaths(binPath) {
  if (!/\.exe$/i.test(binPath)) return []
  const sidecar = `${binPath.slice(0, -4)}.bunx`
  let contents
  try {
    if (!statSync(sidecar).isFile()) return []
    contents = readFileSync(sidecar).toString("utf16le")
  } catch {
    return []
  }
  const end = contents.indexOf('"\0')
  if (end <= 0) return []
  return [join(dirname(dirname(binPath)), contents.slice(0, end).replace(/\\/g, "/"))]
}

function isInsideNodeModules(path) {
  return /(?:^|[\\/])node_modules[\\/]/.test(path)
}

function ownerOfFile(file) {
  let directory = dirname(file)
  for (let depth = 0; depth < OWNER_WALK_UP_LIMIT; depth += 1) {
    const owner = readManifest(join(directory, "package.json"))
    if (owner !== null) return owner
    const parent = dirname(directory)
    if (parent === directory) return null
    directory = parent
  }
  return null
}

function readManifest(path) {
  const text = readWholeFile(path)
  if (text === undefined) return null
  try {
    const parsed = JSON.parse(text)
    if (typeof parsed?.name !== "string" || parsed.name === "") return null
    return { name: parsed.name, version: typeof parsed.version === "string" ? parsed.version : null }
  } catch {
    return null
  }
}

function realPathOf(path) {
  try {
    return realpathSync(path)
  } catch {
    return path
  }
}

// Two paths name the same install when they resolve to the same file. A hardlink shares the
// inode, and one npm prefix listed twice with different letter case on Windows is the same
// directory; realpath collapses neither, so compare dev/ino and fall back to realpath.
function fileIdentity(path) {
  try {
    const stats = statSync(path)
    return `${stats.dev}:${stats.ino}`
  } catch {
    return realPathOf(path)
  }
}

// Only regular files: readFileSync on a FIFO blocks until a writer opens it, hanging the doctor.
function readWholeFile(path) {
  try {
    return statSync(path).isFile() ? readFileSync(path, "utf8") : undefined
  } catch {
    return undefined
  }
}

// A launcher's head is enough to classify it, and a compiled `omo` binary is tens of megabytes.
function readFileHead(path, limit) {
  let descriptor
  try {
    if (!statSync(path).isFile()) return undefined
    descriptor = openSync(path, "r")
    const buffer = Buffer.alloc(limit)
    return buffer.toString("utf8", 0, readSync(descriptor, buffer, 0, limit, 0))
  } catch {
    return undefined
  } finally {
    if (descriptor !== undefined) closeSync(descriptor)
  }
}

/** The dependency names a manifest declares, or undefined when it cannot be read. */
function readDependencyNames(packageRoot) {
  const text = readWholeFile(join(packageRoot, "package.json"))
  if (text === undefined) return undefined
  try {
    const dependencies = JSON.parse(text)?.dependencies
    return new Set(dependencies !== null && typeof dependencies === "object" ? Object.keys(dependencies) : [])
  } catch {
    return undefined
  }
}

/** oh-my-openagent / oh-my-opencode installs in any npm global prefix and in the bun global tree. */
export function findLegacyPackages(environment) {
  const npmModules = environment.isWindows ? ["node_modules"] : ["lib", "node_modules"]
  const bunGlobal = join(environment.bunRoot, "install", "global")
  const roots = [
    ...environment.npmPrefixes.map((prefix) => ({ manager: "npm", modules: join(prefix, ...npmModules) })),
    { manager: "bun", modules: join(bunGlobal, "node_modules"), added: readDependencyNames(bunGlobal) },
  ]
  const seen = new Set()
  const found = []
  for (const { manager, modules, added } of roots) {
    for (const name of LEGACY_PACKAGES) {
      // bun hoists oh-my-openagent's oh-my-opencode payload beside it; only what the user added is theirs to remove.
      if (added !== undefined && !added.has(name)) continue
      const packageDir = join(modules, name)
      const owner = readManifest(join(packageDir, "package.json"))
      if (owner?.name !== name) continue
      const key = fileIdentity(packageDir)
      if (seen.has(key)) continue
      seen.add(key)
      found.push({ manager, name, version: owner.version, packageDir })
    }
  }
  return found
}

/** Which legacy plugin each OpenCode config file still registers, in string or tuple form. */
export function findOpenCodeRegistrations(configFiles) {
  const registrations = []
  for (const path of configFiles) {
    const text = readWholeFile(path)
    if (text === undefined) continue
    let config
    try {
      config = parseJsonc(text)
    } catch {
      continue // OpenCode reports its own unreadable config; guessing at it here would mislead.
    }
    const plugins = Array.isArray(config?.plugin) ? config.plugin : []
    for (const name of LEGACY_PACKAGES) {
      if (plugins.some((entry) => isPluginEntryFor(entry, name))) registrations.push({ name, path })
    }
  }
  return registrations
}

function isPluginEntryFor(entry, name) {
  const spec = Array.isArray(entry) ? entry[0] : entry
  if (typeof spec !== "string") return false
  return spec === name || spec.startsWith(`${name}@`) || spec.startsWith(`${name}/`)
}

function ownerLabel(owner) {
  if (owner === null) return "unknown owner"
  if (owner.name === STANDALONE_LABEL) return `${owner.name} ${owner.version}`
  return owner.version === null ? owner.name : `${owner.name}@${owner.version}`
}

function shellQuote(value) {
  return `'${String(value).replaceAll("'", `'"'"'`)}'`
}

function omoInstallRemoval(entry, bunRoot) {
  if (entry.kind === "standalone") return `rm -f -- ${shellQuote(entry.binPath)}`
  const real = realPathOf(entry.binPath)
  if (real.startsWith(realPathOf(bunRoot))) return `BUN_INSTALL=${shellQuote(bunRoot)} bun remove -g omo-ai`
  const packageMarker = /[\\/]lib[\\/]node_modules[\\/]omo-ai[\\/]/.exec(real)
  const prefix = packageMarker === null ? dirname(entry.directory) : real.slice(0, packageMarker.index)
  return `npm uninstall -g omo-ai --prefix ${shellQuote(prefix)}`
}

function migrationFindings({
  shadowing,
  nativeDirectory,
  legacyPackages,
  registrations,
  restoreCommand,
  omoInstalls = [],
  bunRoot = "",
  standalone = false,
  broken = [],
}) {
  const lines = []
  const first = omoInstalls[0]
  const target =
    first?.kind === "standalone" || (first === undefined && standalone) ? "the standalone omo binary" : "omo-ai"
  // A wrapper whose launch target is gone is broken wherever it sits on PATH, even
  // behind the install that runs; it gets its own line and never the repair offer
  // meant for a working older edition.
  for (const entry of broken) {
    lines.push(
      finding("install.migration", "warn", `broken omo on PATH: ${entry.binPath} launches ${entry.broken}; remove it`, {
        problem: "broken",
        bin_path: entry.binPath,
        launches: entry.broken,
      }),
    )
  }
  for (const entry of shadowing) {
    if (entry.broken !== undefined) continue
    const fix =
      entry.kind === "legacy" && target === "omo-ai"
        ? `${repairCommand()} (repairs it), or remove that file.`
        : nativeDirectory === null
          ? `remove that file, or put ${target === "omo-ai" ? "omo-ai's bin dir" : "the omo binary's directory"} ahead of it on PATH.`
          : `remove that file, or move ${nativeDirectory} ahead of ${entry.directory} on PATH.`
    lines.push(
      finding(
        "install.migration",
        "warn",
        `another omo precedes ${target} on PATH: ${entry.binPath} (${ownerLabel(entry.owner)}). Fix: ${fix}`,
        { problem: "shadowing", bin_path: entry.binPath, owner: ownerLabel(entry.owner), target },
      ),
    )
  }
  // Every further install is a second copy, whatever its kind: two omo-ai installs
  // of different versions, or from different managers, are the same warning. The
  // only exception is the same file reached through two PATH spellings.
  const seenInstalls = new Set()
  if (first !== undefined) seenInstalls.add(fileIdentity(first.binPath))
  const shadowedOmo = omoInstalls.slice(1).filter((entry) => {
    const key = fileIdentity(entry.binPath)
    if (seenInstalls.has(key)) return false
    seenInstalls.add(key)
    return true
  })
  if (shadowedOmo.length > 0) {
    const others = shadowedOmo.map((entry) => `${entry.binPath} (${ownerLabel(entry.owner)})`).join(", ")
    const removals = shadowedOmo.map((entry) => omoInstallRemoval(entry, bunRoot)).join(" and ")
    lines.push(
      finding(
        "install.migration",
        "warn",
        `more than one OmO install is on PATH: ${first.binPath} (${ownerLabel(first.owner)}) runs when you type omo; ${others} never runs. Keep one: ${removals}, or ${omoInstallRemoval(first, bunRoot)} to use the other.`,
        { problem: "duplicate_install", runs: first.binPath, never_runs: shadowedOmo.map((entry) => entry.binPath) },
      ),
    )
  }
  for (const found of legacyPackages) {
    const label = ownerLabel({ name: found.name, version: found.version })
    const remove =
      found.manager === "npm"
        ? restoreCommand === null
          ? `npm uninstall -g ${found.name}`
          : `npm uninstall -g ${found.name}, then re-run ${restoreCommand} if omo disappears.`
        : `bun remove -g ${found.name}`
    lines.push(
      finding(
        "install.migration",
        "warn",
        `legacy package ${label} is still installed globally (${found.manager}: ${found.packageDir}). Remove: ${remove}`,
        {
          problem: "legacy_package",
          name: found.name,
          version: found.version,
          manager: found.manager,
          package_dir: found.packageDir,
        },
      ),
    )
  }
  const byName = new Map()
  for (const { name, path } of registrations) byName.set(name, [...(byName.get(name) ?? []), path])
  for (const [name, paths] of byName) {
    lines.push(
      finding(
        "install.migration",
        "notice",
        `OpenCode still loads the ${name} plugin (${paths.join(", ")}). Keep it if you still use OpenCode; otherwise remove the plugin entry.`,
        { problem: "opencode_registration", plugin: name, paths },
      ),
    )
  }
  return lines
}

// The OpenCode edition's model settings Native does not use: the same line Native's first start
// prints (omo-senpi config-startup), for as long as the gap exists.
export function openCodeRoutingReport({ env, homeDir }) {
  const path = ["omo.jsonc", "omo.json"]
    .map((name) => join(omoHomeDir(env, homeDir), name))
    .find((candidate) => readWholeFile(candidate) !== undefined)
  let document = {}
  if (path !== undefined) {
    try {
      document = parseJsonc(readWholeFile(path))
    } catch {
      return [] // The config loader reports an unreadable omo.jsonc itself.
    }
  }
  const gap = openCodeRoutingGap(document, readEditionRouting({ home: homeDir, env }))
  return gap.length === 0
    ? []
    : [finding("install.migration", "notice", openCodeRoutingNotice(gap), { problem: "opencode_routing", gap })]
}

/** The doctor's migration section. `options.env` / `homeDir` / `platform` keep tests off the real machine. */
export function migrationReport(options, restoreCommand) {
  const env = options.env ?? process.env
  const homeDir = options.homeDir ?? userHomeDir()
  const environment = resolveMigrationEnvironment({ env, platform: options.platform ?? process.platform, homeDir })
  const bins = scanOmoBins(environment)
  const omoInstalls = omoInstallsOnPath(bins)
  return [
    ...migrationFindings({
      shadowing: shadowingOmoBins(bins),
      nativeDirectory: omoInstalls[0]?.directory ?? null,
      legacyPackages: findLegacyPackages(environment),
      registrations: findOpenCodeRegistrations(environment.opencodeConfigFiles),
      restoreCommand,
      omoInstalls,
      bunRoot: environment.bunRoot,
      standalone: options.standalone === true,
      broken: bins.filter((entry) => entry.broken !== undefined),
    }),
    ...openCodeRoutingReport({ env, homeDir }),
  ]
}
