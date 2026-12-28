import assert from "node:assert/strict"
import { existsSync } from "node:fs"
import { mkdir, mkdtemp, readdir, readFile, rm, stat, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { dirname, join } from "node:path"
import test from "node:test"

import {
  collectCommandHooks,
  readAggregateHookManifests,
  readComponentHookManifests,
  readJson,
  root,
} from "./aggregate-plugin-fixture.mjs"

const PLUGIN_ROOT_TARGET_PATTERN = /\$\{PLUGIN_ROOT\}([^"']+)/g
const SKIPPED_DIRECTORY_NAMES = new Set([".git", "node_modules"])
const EXPECTED_BOOTSTRAP_COMMAND = 'node "${PLUGIN_ROOT}/components/bootstrap/dist/cli.js" hook session-start'
// Windows PowerShell 5.1 by absolute path (the default system root; the installer re-roots it at %SystemRoot%).
const WINDOWS_POWERSHELL = "C:\\Windows\\System32\\WindowsPowerShell\\v1.0\\powershell.exe"
const EXPECTED_BOOTSTRAP_COMMAND_WINDOWS =
  WINDOWS_POWERSHELL +
  ' -NoProfile -ExecutionPolicy Bypass -File "${PLUGIN_ROOT}\\components\\bootstrap\\scripts\\bootstrap.ps1"'
// Codex takes commandWindows as one shell line and puts the plugin root into it as text. The root appears once, as the
// quoted -File path: the host shell reads it as a literal and PowerShell receives it as one argument, never as command
// text for a second shell (node-dispatch.windows.test.mjs runs roots named like `R&D`, `a^b`, `x(y)`). The target
// is plugin-relative, resolved by node-dispatch.ps1 against its own location.
const EXPECTED_NODE_DISPATCH_PREFIX =
  WINDOWS_POWERSHELL +
  ' -NoProfile -NonInteractive -ExecutionPolicy Bypass -File "${PLUGIN_ROOT}\\components\\bootstrap\\scripts\\node-dispatch.ps1" '
const POSIX_NODE_COMMAND = /^node "\$\{PLUGIN_ROOT\}\/([^"]+)"(.*)$/
// One plain token each, never starting with `-` (PowerShell -File would bind it as a parameter name).
const TOKEN_SHAPED_ARGUMENTS = /^( [\w.:][\w.:-]*)*$/

async function pathExists(absolutePath) {
  try {
    await stat(absolutePath)
    return true
  } catch (error) {
    if (error instanceof Error && "code" in error && error.code === "ENOENT") return false
    throw error
  }
}

async function findHooksManifestPaths(directory, results = []) {
  const entries = await readdir(directory, { withFileTypes: true })
  for (const entry of entries) {
    if (SKIPPED_DIRECTORY_NAMES.has(entry.name)) continue
    const path = join(directory, entry.name)
    if (entry.isDirectory()) {
      await findHooksManifestPaths(path, results)
      continue
    }
    if (entry.name === "hooks.json") results.push(path)
  }
  return results
}

function collectAsyncOptIns(value, manifestPath, offenders) {
  if (Array.isArray(value)) {
    for (const entry of value) collectAsyncOptIns(entry, manifestPath, offenders)
    return offenders
  }
  if (typeof value !== "object" || value === null) return offenders
  if (value.async === true) offenders.push(manifestPath)
  for (const entry of Object.values(value)) collectAsyncOptIns(entry, manifestPath, offenders)
  return offenders
}

function collectPluginRootTargets(handler) {
  const targets = []
  for (const commandText of [handler.command, handler.commandWindows]) {
    if (typeof commandText !== "string") continue
    for (const match of commandText.matchAll(PLUGIN_ROOT_TARGET_PATTERN)) {
      targets.push(match[1].split(/[\\/]/).filter((part) => part.length > 0))
    }
  }
  return targets
}

async function readHookManifestsWithRoots() {
  const aggregate = (await readAggregateHookManifests()).map(({ source, hooks }) => ({ source, hooks, roots: [root] }))
  const components = (await readComponentHookManifests()).map(({ source, hooks }) => ({
    source,
    hooks,
    roots: [dirname(dirname(join(root, source))), root],
  }))
  return [...aggregate, ...components]
}

function findBootstrapSessionStartHandlers(hooks) {
  const groups = Array.isArray(hooks.hooks?.SessionStart) ? hooks.hooks.SessionStart : []
  const located = []
  for (const group of groups) {
    for (const handler of group.hooks ?? []) {
      if (typeof handler.command !== "string") continue
      if (!handler.command.includes("components/bootstrap/dist/cli.js")) continue
      located.push({ group, handler })
    }
  }
  return located
}

test("#given every hooks.json under the plugin #when handlers are inspected #then no entry opts into unsupported async execution", async () => {
  // given
  const manifestPaths = await findHooksManifestPaths(root)

  // when
  const offenders = []
  for (const manifestPath of manifestPaths) {
    collectAsyncOptIns(JSON.parse(await readFile(manifestPath, "utf8")), manifestPath, offenders)
  }

  // then
  assert(manifestPaths.length >= 2, "expected the aggregate and component hooks manifests to be discovered")
  assert.deepEqual(
    offenders,
    [],
    `Codex skips async hooks silently; remove "async": true from: ${offenders.join(", ")}`,
  )
})

test("#given aggregate and component hook manifests #when command targets are resolved #then every command and commandWindows target exists", async () => {
  // given
  const manifests = await readHookManifestsWithRoots()

  // when
  const missing = []
  for (const manifest of manifests) {
    for (const { handler } of collectCommandHooks(manifest.hooks, manifest.source)) {
      for (const targetParts of collectPluginRootTargets(handler)) {
        const candidates = manifest.roots.map((rootPath) => join(rootPath, ...targetParts))
        let found = false
        for (const candidate of candidates) {
          if (await pathExists(candidate)) {
            found = true
            break
          }
        }
        if (!found) missing.push(`${manifest.source}: ${targetParts.join("/")}`)
      }
    }
  }

  // then
  assert.deepEqual(missing, [])
})

test("#given aggregate hook manifests #when command handlers are inspected #then each has a Windows dispatcher", async () => {
  // given
  const aggregateHooks = await readAggregateHookManifests()

  // when
  const missing = []
  for (const manifest of aggregateHooks) {
    for (const { handler } of collectCommandHooks(manifest.hooks, manifest.source)) {
      if (typeof handler.commandWindows === "string" && handler.commandWindows.length > 0) continue
      missing.push(`${manifest.source}: ${handler.command}`)
    }
  }

  // then
  assert.deepEqual(missing, [], `Aggregate hook commands need commandWindows dispatchers:\n${missing.join("\n")}`)
})

test("#given the bootstrap component #when its SessionStart registration is inspected #then aggregate and component entries declare both platform commands", async () => {
  // given
  const aggregateHooks = (await readAggregateHookManifests()).find(({ source }) =>
    source.endsWith("session-start-checking-bootstrap-provisioning.json"),
  )?.hooks
  const componentHooks = await readJson("components/bootstrap/hooks/hooks.json")

  // when
  const aggregateEntries = findBootstrapSessionStartHandlers(aggregateHooks ?? {})
  const componentEntries = findBootstrapSessionStartHandlers(componentHooks)

  // then
  for (const [label, entries] of [
    ["aggregate", aggregateEntries],
    ["component", componentEntries],
  ]) {
    assert.equal(entries.length, 1, `${label} hooks.json must register exactly one bootstrap SessionStart handler`)
    const { group, handler } = entries[0]
    assert.equal(group.matcher, undefined, `${label} bootstrap SessionStart entry must be matcher-less`)
    assert.equal(handler.type, "command")
    assert.equal(handler.command, EXPECTED_BOOTSTRAP_COMMAND)
    assert.equal(handler.commandWindows, EXPECTED_BOOTSTRAP_COMMAND_WINDOWS)
    assert.equal(typeof handler.timeout, "number")
    assert(handler.timeout <= 60, `${label} bootstrap timeout must stay <= 60 seconds`)
    assert.equal(typeof handler.statusMessage, "string")
    assert.match(handler.statusMessage, /^\(OmO [^)]+\) .+$/)
  }
})

test("#given non-bootstrap aggregate hook manifests #when commandWindows entries are read #then they launch the managed Node dispatcher", async () => {
  // given
  const aggregateHooks = await readAggregateHookManifests()

  // when
  const offenders = []
  for (const manifest of aggregateHooks) {
    for (const { handler } of collectCommandHooks(manifest.hooks, manifest.source)) {
      if (handler.command === EXPECTED_BOOTSTRAP_COMMAND) continue
      if (
        typeof handler.commandWindows !== "string" ||
        !handler.commandWindows.startsWith(EXPECTED_NODE_DISPATCH_PREFIX)
      ) {
        offenders.push(`${manifest.source}: ${handler.commandWindows ?? "<missing>"}`)
      }
    }
  }

  // then
  assert.deepEqual(
    offenders,
    [],
    `Non-bootstrap aggregate hooks must use node-dispatch.ps1 on Windows:\n${offenders.join("\n")}`,
  )
})

test("#given non-bootstrap aggregate hook manifests #when both platform commands are compared #then Windows runs the same target and arguments", async () => {
  // given
  const aggregateHooks = await readAggregateHookManifests()

  // when
  const mismatches = []
  for (const manifest of aggregateHooks) {
    for (const { handler } of collectCommandHooks(manifest.hooks, manifest.source)) {
      if (handler.command === EXPECTED_BOOTSTRAP_COMMAND) continue
      const posix = POSIX_NODE_COMMAND.exec(handler.command)
      const expected =
        posix === null ? null : `${EXPECTED_NODE_DISPATCH_PREFIX}${posix[1].replaceAll("/", "\\")}${posix[2]}`
      if (handler.commandWindows !== expected) mismatches.push(`${manifest.source}: ${handler.commandWindows}`)
    }
  }

  // then
  assert.deepEqual(mismatches, [], "commandWindows must dispatch the target the POSIX command runs, with its arguments")
})

test("#given non-bootstrap aggregate hook manifests #when hook arguments are read #then each is one token node-dispatch.ps1 forwards as written", async () => {
  // given
  const aggregateHooks = await readAggregateHookManifests()

  // when
  const offenders = []
  for (const manifest of aggregateHooks) {
    for (const { handler } of collectCommandHooks(manifest.hooks, manifest.source)) {
      if (handler.command === EXPECTED_BOOTSTRAP_COMMAND) continue
      const posix = POSIX_NODE_COMMAND.exec(handler.command)
      if (posix !== null && !TOKEN_SHAPED_ARGUMENTS.test(posix[2])) offenders.push(`${manifest.source}: ${posix[2]}`)
    }
  }

  // then
  assert.deepEqual(
    offenders,
    [],
    "hook arguments must be single plain tokens that do not start with -: node-dispatch.ps1 forwards them as written",
  )
})

// How cmd.exe and PowerShell find the program a command line starts with: a drive-rooted path is used as written; a
// bare name is looked up in the working directory (cmd.exe) and then in each PATH entry, with .exe appended.
function windowsLaunchTarget(token, { cwd, path }) {
  if (/^[A-Za-z]:\\/.test(token)) return token
  const names = /\.[^.\\]+$/.test(token) ? [token] : [token, `${token}.exe`]
  for (const directory of [cwd, ...path]) {
    for (const name of names) if (existsSync(join(directory, name))) return join(directory, name)
  }
  return null
}

// Security contract: a repository the user opens is the hook's working directory and may carry its own
// powershell.exe / pwsh.exe, as may a PATH entry ahead of System32. The launcher must be named by absolute path so
// neither can run. The Windows suites (node-dispatch-discovery.windows.test.mjs) launch the real line with such decoys.
test("#given powershell.exe and pwsh.exe planted in the working directory and first on PATH #when every commandWindows launcher is resolved #then no planted executable is chosen", async () => {
  // given
  const planted = await mkdtemp(join(tmpdir(), "omo-planted-powershell-"))
  try {
    const cwd = join(planted, "opened repo")
    const pathDirectory = join(planted, "early path entry")
    for (const directory of [cwd, pathDirectory]) {
      await mkdir(directory, { recursive: true })
      for (const decoy of ["powershell.exe", "pwsh.exe"]) await writeFile(join(directory, decoy), "decoy")
    }
    const manifests = await readHookManifestsWithRoots()

    // when
    const offenders = []
    let launchers = 0
    for (const manifest of manifests) {
      for (const { handler } of collectCommandHooks(manifest.hooks, manifest.source)) {
        if (typeof handler.commandWindows !== "string") continue
        launchers += 1
        const token = handler.commandWindows.split(" ", 1)[0]
        const target = windowsLaunchTarget(token, { cwd, path: [pathDirectory] })
        if (target !== token || !/\\powershell\.exe$/i.test(target))
          offenders.push(`${manifest.source}: ${token} -> ${target}`)
      }
    }

    // then
    assert(launchers > 0, "expected commandWindows launchers in the hook manifests")
    assert.deepEqual(offenders, [], "commandWindows must start with PowerShell by absolute path, never a bare name")
  } finally {
    await rm(planted, { recursive: true, force: true })
  }
})

test("#given the built bootstrap bundle #when its module references are inspected #then it depends on Node built-ins only", async () => {
  // given
  const bundlePath = join(root, "components", "bootstrap", "dist", "cli.js")
  assert.equal(await pathExists(bundlePath), true, "components/bootstrap/dist/cli.js must exist after the plugin build")
  const bundle = await readFile(bundlePath, "utf8")

  // when
  const externalSpecifiers = [
    ...[...bundle.matchAll(/\brequire\(["']([^"']+)["']\)/g)].map((match) => match[1]),
    ...[...bundle.matchAll(/\bfrom\s*["']([^"']+)["']/g)].map((match) => match[1]),
  ].filter((specifier) => !specifier.startsWith("node:"))

  // then
  assert(bundle.length > 0, "bootstrap bundle must not be empty")
  assert.deepEqual(externalSpecifiers, [], "bootstrap dist must bundle everything except node: built-ins")
})
