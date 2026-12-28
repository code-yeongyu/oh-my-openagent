/**
 * Read and write the engine's `<agentDir>/auth.json`: every setup stage that imports a key goes
 * through here, so they all escape, back up and write it the same way.
 */

import { existsSync, readFileSync } from "node:fs"
import { dirname } from "node:path"
import { assertNotRealAgentStateInTests } from "./agent-dir.js"
import { REAL_SETUP_FS } from "./setup-fs.js"

// opencode keeps a pasted key verbatim and never interprets it, but the engine resolves every stored
// key as a config value: a leading `!` runs a shell command and `$NAME` / `${NAME}` interpolate the
// environment. `$$` and `$!` are the engine's literal escapes, so the engine reads back the exact
// bytes opencode held.
export function literalConfigValue(value) {
  return value.replace(/[$!]/g, "$$$&")
}

export function readAuthStore(path) {
  if (!existsSync(path)) return { entries: {}, bytes: undefined }
  const bytes = readFileSync(path, "utf8")
  try {
    const entries = JSON.parse(bytes)
    if (entries === null || typeof entries !== "object" || Array.isArray(entries)) throw new Error("expected object")
    return { entries, bytes }
  } catch {
    return { malformed: true, bytes }
  }
}

// The placeholder shapes omo's and senpi's test fixtures store as keys. One of them reached a real auth.json and every
// request on that provider failed (#16885), so no read stage imports one and the writer refuses one.
const FIXTURE_CREDENTIAL = /^(?:SK-SENTINEL-|sk-test-SYNTHETIC-)/i

/** @param {string} key */
export function isFixtureCredential(key) {
  return FIXTURE_CREDENTIAL.test(key.trim())
}

/** A test fixture's placeholder reached an auth.json write; it is never a credential (#16885). */
export class FixtureCredentialError extends Error {
  /** @param {string} provider */
  constructor(provider) {
    super(`Refusing to store a test fixture placeholder as the ${provider} key`)
    this.name = "FixtureCredentialError"
    this.provider = provider
  }
}

export function timestamp() {
  return new Date().toISOString().replace(/[-:]/g, "")
}

// The credential and custom-provider stages of one run can both rewrite auth.json within the same
// millisecond. The first backup holds the older bytes, so a later one never replaces it.
function backup(path, fs) {
  try {
    fs.copyFile(path, `${path}.bak-${timestamp()}`, { exclusive: true })
  } catch (error) {
    if (error.code !== "EEXIST") throw error
  }
}

export function writeAuthStore(path, current, additions, fs = REAL_SETUP_FS) {
  assertNotRealAgentStateInTests(path)
  const fixture = additions.find((item) => isFixtureCredential(item.key))
  if (fixture !== undefined) throw new FixtureCredentialError(fixture.provider)
  fs.mkdir(dirname(path), { recursive: true, mode: 0o700 })
  if (current.bytes !== undefined) backup(path, fs)
  const next = { ...current.entries }
  for (const item of additions) next[item.provider] = { type: "api_key", key: item.key }
  const temporary = `${path}.tmp-${process.pid}`
  try {
    fs.writeFile(temporary, JSON.stringify(next, null, 2), { encoding: "utf8", mode: 0o600 })
    fs.chmod(temporary, 0o600)
    fs.rename(temporary, path)
    fs.chmod(path, 0o600)
  } finally {
    fs.remove(temporary)
  }
}
