import { copyFileSync, existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs"
import { homedir } from "node:os"
import { join, resolve, sep } from "node:path"

/**
 * The one place that answers "where does omo keep engine state".
 *
 * Every omo entry point - the published launcher, `omo doctor`, `omo setup`, and the locally
 * installed launcher - MUST resolve the directory through this module. Each surface previously
 * carried its own default, so the product read three different directories depending on how it
 * was started, and an update that changed one of them looked exactly like erased settings.
 */

/** Env names carrying an explicit agent-state directory, most specific first. */
export const AGENT_DIR_ENV_NAMES = ["OMO_CODING_AGENT_DIR", "SENPI_CODING_AGENT_DIR", "PI_CODING_AGENT_DIR"]

/** Marker proving the legacy flat directory was already inspected; written last. */
export const ADOPTION_MARKER = ".adopted-from-omo-flat"

/**
 * State files carried forward from the legacy flat layout. Deliberately an allowlist of small
 * configuration files: sessions, caches and logs stay where they are, so startup never turns into
 * an unbounded copy.
 */
export const ADOPTED_STATE_FILES = [
  "settings.json",
  "auth.json",
  "models.json",
  "models-store.json",
  "mcp.json",
  "trust.json",
]

/**
 * The user's home read from the environment on every call, as Node's os.homedir() does: HOME on POSIX, USERPROFILE
 * on Windows, the OS answer when unset or empty. Bun's os.homedir() keeps the HOME the process started with (#15526).
 * Plain-JS twin of packages/utils/src/home-directory.ts: bin/ ships unbuilt, so it cannot import that TypeScript.
 */
export function userHomeDir(env = process.env, platform = process.platform) {
  const fromEnv = platform === "win32" ? env.USERPROFILE : env.HOME
  return fromEnv ? fromEnv : homedir()
}

/** Names the directory that replaces `<home>/.omo` for one process and everything it starts (#17049). */
const OMO_HOME_ENV = "OMO_HOME"

/**
 * The omo home: `OMO_HOME` when set, otherwise `<home>/.omo`.
 * Plain-JS twin of omoHomeDir in packages/utils/src/home-directory.ts, which documents the contract.
 */
export function omoHomeDir(env = process.env, home = userHomeDir(env), paths = { join, resolve }) {
  const configured = env[OMO_HOME_ENV]?.trim()
  return configured ? paths.resolve(configured) : paths.join(home, ".omo")
}

const OMO_HOME_FLAG = "--omo-home"

/** `--omo-home` without a directory: the start refuses instead of silently using the user's omo home. */
export class OmoHomeFlagError extends Error {
  constructor() {
    super(`${OMO_HOME_FLAG} needs a directory: ${OMO_HOME_FLAG} <dir> or ${OMO_HOME_FLAG}=<dir>`)
    this.name = "OmoHomeFlagError"
  }
}

/**
 * The CLI spelling of OMO_HOME: removes every `--omo-home <dir>` / `--omo-home=<dir>` before a `--` from argv (index 2
 * on) and exports the last one as OMO_HOME, so the command, the engine and every process they start see one omo home.
 * @param {string[]} argv process.argv, edited in place
 * @param {Record<string, string | undefined>} env process.env, edited in place
 */
export function applyOmoHomeFlag(argv = process.argv, env = process.env) {
  let directory
  for (let index = 2; index < argv.length && argv[index] !== "--";) {
    const argument = argv[index]
    if (argument !== OMO_HOME_FLAG && !argument.startsWith(`${OMO_HOME_FLAG}=`)) {
      index += 1
      continue
    }
    const inline = argument !== OMO_HOME_FLAG
    const value = inline ? argument.slice(OMO_HOME_FLAG.length + 1) : argv[index + 1]
    if (value === undefined || value.trim() === "" || (!inline && value.startsWith("-"))) throw new OmoHomeFlagError()
    directory = value
    argv.splice(index, inline ? 1 : 2)
  }
  if (directory !== undefined) env[OMO_HOME_ENV] = resolve(directory)
}

/** Windows launches carry the runtime home in the environment, which must outrank os.homedir. */
export function runtimeHome(env = process.env) {
  return env.HOME || env.USERPROFILE || userHomeDir(env)
}

/**
 * Set only by omo's test preload (test-hermetic-home.ts): a JSON array of the directories holding the real account's
 * agent state, recorded before the run redirected HOME. A process a test starts inherits it with the environment.
 */
export const TEST_AGENT_DIR_GUARD_ENV = "OMO_TEST_AGENT_DIR_GUARD"
/** Lets one test run opt in to the real agent dir on purpose. */
export const TEST_USE_REAL_AGENT_DIR_ENV = "OMO_TEST_USE_REAL_AGENT_DIR"

/** A test run resolved the real account's agent state, where its writes would land in live credentials (#16911). */
export class RealAgentDirInTestError extends Error {
  /** @param {string} agentDir */
  constructor(agentDir) {
    super(
      `Refusing to use the real agent directory ${agentDir} from a test run. ` +
        `Point OMO_CODING_AGENT_DIR at a temp dir, or set ${TEST_USE_REAL_AGENT_DIR_ENV}=1 to opt in.`,
    )
    this.name = "RealAgentDirInTestError"
    this.agentDir = agentDir
  }
}

/** @param {string} path */
function guardForm(path) {
  const absolute = resolve(path)
  return process.platform === "darwin" || process.platform === "win32" ? absolute.toLowerCase() : absolute
}

/**
 * Refuses, in a test run, any path that is or lies inside the real account's recorded agent state. Every writer of a
 * state file checks the path it writes, so a path composed without canonicalAgentDir() is refused too (#16885).
 * @param {string} agentDir
 * @param {Readonly<Record<string, string | undefined>>} env
 */
export function assertNotRealAgentStateInTests(agentDir, env = process.env) {
  const recorded = env[TEST_AGENT_DIR_GUARD_ENV]
  if (!recorded || env[TEST_USE_REAL_AGENT_DIR_ENV] === "1") return agentDir
  const roots = JSON.parse(recorded)
  const target = guardForm(agentDir)
  const refused = roots.some((root) => {
    const form = guardForm(root)
    return target === form || target.startsWith(form + sep)
  })
  if (!refused) return agentDir
  const error = new RealAgentDirInTestError(agentDir)
  // One stderr line too: a caller that redacts or swallows the error (omo setup's fatal path) still shows the refusal.
  process.stderr.write(`omo test guard: ${error.message}\n`)
  throw error
}

/** Where omo keeps engine state: an explicit override, otherwise the canonical branded location. */
export function canonicalAgentDir(env = process.env, home = runtimeHome(env)) {
  for (const name of AGENT_DIR_ENV_NAMES) {
    const configured = env[name]?.trim()
    if (configured) return assertNotRealAgentStateInTests(resolve(configured), env)
  }
  return assertNotRealAgentStateInTests(defaultAgentDir(home, env), env)
}

export function defaultAgentDir(home, env = process.env) {
  return join(omoHomeDir(env, home), "agent")
}

/** Pre-unification layout: engine state written directly under the config directory. */
export function legacyFlatAgentDir(home, env = process.env) {
  return omoHomeDir(env, home)
}

function timestamp() {
  return new Date().toISOString().replace(/[-:]/g, "")
}

function readJsonFile(path) {
  try {
    const parsed = JSON.parse(readFileSync(path, "utf8"))
    if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) return undefined
    return parsed
  } catch {
    // A hand-edited settings file must never stop the agent from starting; leaving it unparsed
    // also leaves the marker unwritten, so a repaired file is still adopted on a later launch.
    return undefined
  }
}

/** Keys that must never be copied between state objects, whatever a legacy file contains. */
const UNSAFE_KEYS = new Set(["__proto__", "constructor", "prototype"])

function isPlainObject(value) {
  return value !== null && typeof value === "object" && !Array.isArray(value)
}

/**
 * Recursively copies properties the canonical object is missing. Present values are never
 * overwritten: the canonical file is always the newer truth, the flat file only fills its
 * gaps. Objects recurse so partially overlapping subtrees keep their missing leaves; arrays,
 * scalars and nulls never merge element-wise. Returns the number of properties copied and
 * collects the top-level keys that gained additions into `touched`.
 */
function mergeMissing(source, target, touched, owner = null) {
  let copied = 0
  for (const key of Object.keys(source)) {
    if (UNSAFE_KEYS.has(key)) continue
    const value = source[key]
    const topKey = owner ?? key
    if (!(key in target)) {
      target[key] = value
      touched.add(topKey)
      copied += 1
      continue
    }
    if (isPlainObject(value) && isPlainObject(target[key])) {
      copied += mergeMissing(value, target[key], touched, topKey)
    }
  }
  return copied
}

/**
 * Backfills properties an existing canonical state file is missing. Present values are never
 * overwritten: the canonical file is always the newer truth, the flat file only fills its gaps.
 * Returns the touched top-level keys, or undefined when either side cannot be parsed - leaving
 * the marker unwritten, so a repaired file is still adopted on a later launch.
 */
function backfillJsonObject(source, target) {
  const legacy = readJsonFile(source)
  const current = readJsonFile(target)
  if (!legacy || !current) return undefined

  const touched = new Set()
  if (mergeMissing(legacy, current, touched) === 0) return []

  copyFileSync(target, `${target}.bak-${timestamp()}`)
  writeFileSync(target, `${JSON.stringify(current, null, 2)}\n`)
  return [...touched]
}

/**
 * One-time carry-forward from the legacy flat directory into the canonical one.
 *
 * Unifying the directory would otherwise present itself as one more reset to anyone whose state
 * still lives in the flat layout. Idempotent, never overwrites an existing canonical file or
 * value: when a canonical file already exists its missing entries - at any depth for objects -
 * are merged in instead, so credentials adopted before the runtime created its own files are
 * never dropped. Skipped entirely when the user pinned a directory of their own.
 */
/** @typedef {{ adopted: boolean, copied: string[], backfilled: string[] }} AdoptionResult */

/**
 * Creates the agent dir the engine will use when it does not exist yet, owner-only (0700), so a
 * group-writable umask (002, common on shared and default-group Linux setups) cannot leave it open.
 * The engine refuses to publish its keys under a dir any group or other user can write
 * (unsafe_key_record), so a dir created under the umask stopped a fresh install's first boot (#13958).
 * An EXISTING dir is never changed: one the user opened up is still refused, which is the safety check.
 */
export function ensureAgentDir(agentDir) {
  if (existsSync(agentDir)) return
  mkdirSync(agentDir, { recursive: true, mode: 0o700 })
}

/** @returns {AdoptionResult} */
export function adoptLegacyFlatState(env = process.env, home = runtimeHome(env)) {
  /** @type {AdoptionResult} */
  const result = { adopted: false, copied: [], backfilled: [] }
  const canonical = canonicalAgentDir(env, home)
  if (canonical !== defaultAgentDir(home, env)) return result

  const flat = legacyFlatAgentDir(home, env)
  if (!existsSync(flat)) return result
  if (existsSync(join(canonical, ADOPTION_MARKER))) return result

  let parseFailed = false
  for (const file of ADOPTED_STATE_FILES) {
    const source = join(flat, file)
    if (!existsSync(source)) continue
    const target = join(canonical, file)
    if (!existsSync(target)) {
      if (file === "settings.json" && readJsonFile(source) === undefined) {
        parseFailed = true
        continue
      }
      ensureAgentDir(canonical)
      copyFileSync(source, target)
      result.copied.push(file)
      continue
    }
    const backfilled = backfillJsonObject(source, target)
    if (backfilled === undefined) parseFailed = true
    else if (file === "settings.json") result.backfilled.push(...backfilled)
    else result.backfilled.push(...backfilled.map((key) => `${file}:${key}`))
  }

  result.adopted = result.copied.length > 0 || result.backfilled.length > 0
  if (!parseFailed && (result.adopted || existsSync(canonical))) {
    ensureAgentDir(canonical)
    writeFileSync(join(canonical, ADOPTION_MARKER), `${flat}\n`)
  }
  return result
}
