import { existsSync, readdirSync } from "node:fs"
import { join } from "node:path"

/** Arguments that mean the caller already chose a session, or is not opening the TUI. */
const SESSION_FLAGS = [
  "--continue",
  "-c",
  "--session",
  "-s",
  "--resume",
  "-r",
  "--fork",
  "--new",
  "--print",
  "-p",
  "--mode",
  "--version",
  "-v",
  "--help",
  "-h",
]

/** Subcommands that never open the interactive TUI. */
const COMMANDS = new Set([
  "install",
  "remove",
  "uninstall",
  "update",
  "list",
  "config",
  "models",
  "auth",
  "host",
  "schedule",
  "login",
  "logout",
  "whoami",
  "account",
  "remote",
  "sync",
  "__device-service-bootstrap",
])

/** The engine files sessions under one directory per cwd, named from the path itself. */
export function sessionDirectory(agentDir, cwd) {
  const normalized = cwd.replace(/\\/gu, "/").replace(/^\/+/u, "").replace(/\/+$/u, "")
  return join(agentDir, "sessions", `--${normalized.replace(/[/:]/gu, "-")}--`)
}

function hasSession(dir) {
  if (!existsSync(dir)) return false
  try {
    return readdirSync(dir).some((entry) => entry.endsWith(".jsonl"))
  } catch {
    return false
  }
}

/**
 * Reopen the newest session of the current project by default, the way the standalone app
 * behaves elsewhere: an interactive launch with no session flag continues that project's latest
 * session, and a project with no session starts fresh. Set OMO_AUTO_RESUME=0 to opt out.
 */
export function withAutoResume(args, options) {
  const env = options.env ?? process.env
  const disabled = ["0", "false", "off"].includes(String(env.OMO_AUTO_RESUME ?? "").toLowerCase())
  if (disabled) return args
  const list = [...args]
  // Everything after `--` is positional prompt text: a generated option placed there would be
  // read as part of the prompt and never reach the CLI parser.
  const separator = list.indexOf("--")
  const optionsPart = separator === -1 ? list : list.slice(0, separator)
  const positional = separator === -1 ? [] : list.slice(separator)
  if (optionsPart.some((arg) => SESSION_FLAGS.includes(arg))) return list
  const first = optionsPart.find((arg) => !arg.startsWith("-"))
  if (first !== undefined && COMMANDS.has(first)) return list
  const interactive = optionsPart.length === 0 || optionsPart.includes("--omo-side-panel")
  if (!interactive) return list
  const dir = sessionDirectory(options.agentDir, options.cwd ?? process.cwd())
  if (!hasSession(dir)) return list
  return [...optionsPart, "--continue", ...positional]
}
