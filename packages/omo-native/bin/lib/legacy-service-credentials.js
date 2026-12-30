import { lstatSync, readFileSync, unlinkSync } from "node:fs"
import { join } from "node:path"
import { omoHomeDir, runtimeHome } from "./agent-dir.js"
import { isEngineCommand } from "./engine-commands.js"
import { ENGINE_PROTOCOL_MODE_FLAGS, INTERNAL_SUPERVISOR_FLAG } from "./mode-flags.js"

// An intermediate sign-in build left device private keys and refresh material in a plaintext
// `~/.omo/credentials.json`, sometimes world-readable (#10697). Credentials now live only in the OS
// keystore, so nothing reads this file; remove it on launch. Only the exact legacy shape is removed:
// a regular file (never a symlink or FIFO) whose JSON object carries both private keys.
const MAX_LEGACY_BYTES = 64 * 1024

export function removeLegacyServiceCredentials(home = runtimeHome()) {
  const path = join(omoHomeDir(process.env, home), "credentials.json")
  let stats
  try {
    stats = lstatSync(path)
  } catch {
    return false
  }
  if (!stats.isFile() || stats.size > MAX_LEGACY_BYTES) return false

  let parsed
  try {
    parsed = JSON.parse(readFileSync(path, "utf8"))
  } catch {
    return false
  }
  if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) return false
  if (!("signingPrivateKey" in parsed) || !("sealingPrivateKey" in parsed)) return false

  try {
    unlinkSync(path)
  } catch {
    return false
  }
  return true
}

// This runs before the launcher dispatches its own commands, including the commands that
// never reach the engine. Protocol output must stay quiet even on a terminal.
const launcherCommands = new Set([
  "account",
  "app-server",
  "daemon",
  "doctor",
  "login",
  "logout",
  "loro-smoke",
  "remote",
  "setup",
  "sync",
  "telemetry",
  "thread",
  "trust",
  "ulw-loop",
  "whoami",
])
const quietFlags = new Set([
  ...ENGINE_PROTOCOL_MODE_FLAGS,
  INTERNAL_SUPERVISOR_FLAG,
  "--mode",
  "--json",
  "--print",
  "-p",
  "--help",
  "-h",
  "--version",
  "-v",
  "--list-models",
  "--list-tips",
  "--export",
  "--print-prompt-sizes",
])

/** @param {readonly string[]} args
 * @param {{stdin: {isTTY?: boolean}, stdout: {isTTY?: boolean}, stderr: {isTTY?: boolean}}} terminal */
export function legacyLoginNotice(args, terminal) {
  if (isEngineCommand(args) || launcherCommands.has(args[0]) || args[0]?.startsWith("__")) return
  for (const arg of args) {
    if (arg === "--") break
    if (quietFlags.has(arg.split("=", 1)[0])) return
  }
  if (!terminal.stderr.isTTY || !terminal.stdout.isTTY || !terminal.stdin.isTTY) return
  return "omo: Removed legacy credentials from this computer. Review your devices and run `omo login` to sign in again."
}

export function cleanupLegacyServiceCredentials(args) {
  // The successful unlink is the one-shot gate, including across re-execs. Never use
  // identifiers from a local file as authority to revoke a remote device.
  if (!removeLegacyServiceCredentials()) return
  const notice = legacyLoginNotice(args, process)
  if (notice) process.stderr.write(`${notice}\n`)
}
