import { cellCommandLines } from "../claim-receipt/cell-commands"
import { shellSegments } from "../claim-receipt/shell-words"

const SHELL_TOOLS: ReadonlySet<string> = new Set(["bash", "powershell"])
const MAX_DEPTH = 3
const ASSIGNMENT = /^[A-Za-z_][A-Za-z0-9_]*=/
const SHELL_KEYWORDS: ReadonlySet<string> = new Set([
  "do",
  "then",
  "else",
  "elif",
  "if",
  "while",
  "until",
  "!",
  "{",
  "}",
])
const WRAPPERS: ReadonlySet<string> = new Set(["env", "time", "nohup", "command", "exec", "sudo", "nice", "timeout"])
const SHELLS: ReadonlySet<string> = new Set(["bash", "sh", "zsh"])
// A line that runs the github skill's own scripts (its CLI, SDK or MCP) is the skill at work, not a gh habit.
const GITHUB_SKILL_PATH = /(?:^|[\\/])skills[\\/]github[\\/]/
// The github skill's "No operation, by design" list: these run on the gh CLI itself, so they draw no reminder.
const GH_ONLY_COMMANDS: ReadonlySet<string> = new Set([
  "alias",
  "completion",
  "config",
  "extension",
  "skill",
  "copilot",
  "agent-task",
])
const GH_ONLY_SUBCOMMANDS: ReadonlySet<string> = new Set([
  "auth login",
  "auth logout",
  "auth refresh",
  "auth switch",
  "auth setup-git",
  "auth token",
  "repo set-default",
  "codespace ssh",
  "codespace cp",
  "codespace code",
  "codespace jupyter",
  "codespace ports",
  "codespace logs",
  "codespace rebuild",
  "attestation verify",
  "release verify",
  "release verify-asset",
])

const basename = (path: string): string => path.slice(Math.max(path.lastIndexOf("/"), path.lastIndexOf("\\")) + 1)

// `timeout 30 gh ...` carries a duration after its flags; the other wrappers go straight to the command.
function skipWrapper(exe: string, argv: readonly string[]): readonly string[] {
  let rest = argv.slice(1)
  while (rest.length > 0 && (rest[0] as string).startsWith("-")) rest = rest.slice(1)
  return exe === "timeout" ? rest.slice(1) : rest
}

function ghOnly(args: readonly string[]): boolean {
  const [command, subcommand] = args.filter((arg) => !arg.startsWith("-"))
  if (command === undefined) return false
  return GH_ONLY_COMMANDS.has(command) || GH_ONLY_SUBCOMMANDS.has(`${command} ${subcommand ?? ""}`)
}

function argvRunsGh(argv: readonly string[], depth: number): boolean {
  let rest = argv
  while (rest.length > 0) {
    const word = rest[0] as string
    if (ASSIGNMENT.test(word) || SHELL_KEYWORDS.has(word)) {
      rest = rest.slice(1)
      continue
    }
    const exe = basename(word)
    if (WRAPPERS.has(exe)) {
      rest = skipWrapper(exe, rest)
      continue
    }
    if (SHELLS.has(exe)) {
      const flagIndex = rest.findIndex((arg, index) => index > 0 && /^-[a-z]*c$/.test(arg))
      const script = flagIndex === -1 ? undefined : rest[flagIndex + 1]
      return script !== undefined && depth < MAX_DEPTH && lineRunsGh(script, depth + 1)
    }
    return (exe === "gh" || exe === "gh.exe") && !ghOnly(rest.slice(1))
  }
  return false
}

/**
 * Whether a shell command line runs the `gh` executable itself in any segment, for something other than a gh-only
 * command; a mention of `gh` never counts.
 */
export function lineRunsGh(line: string, depth = 0): boolean {
  if (GITHUB_SKILL_PATH.test(line)) return false
  return shellSegments(line).some((argv) => argvRunsGh(argv, depth))
}

/** Whether a bash/powershell command or an eval cell's shell strings ran `gh`. */
export function toolCallRunsGh(toolName: string, input: Readonly<Record<string, unknown>>): boolean {
  if (SHELL_TOOLS.has(toolName)) return typeof input["command"] === "string" && lineRunsGh(input["command"])
  if (toolName === "eval" && typeof input["code"] === "string")
    return cellCommandLines(input["code"]).some(({ lines }) => lines.some((line) => lineRunsGh(line)))
  return false
}
