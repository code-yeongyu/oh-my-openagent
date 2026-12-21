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
const GITHUB_SKILL_PATH = /(?:^|[\\/])skills[\\/]github[\\/]/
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
const GENERAL_SDK_GROUPS: ReadonlySet<string> = new Set([
  "pr",
  "issue",
  "run",
  "workflow",
  "release",
  "repo",
  "search",
  "api",
  "label",
  "secret",
  "variable",
])
export const GENERAL_GUIDANCE = "__github_sdk_general__"

export const GITHUB_SDK_OPERATIONS = {
  "pr view": "client.pr.view({ repo, number })",
  "pr checks": "client.pr.checks({ repo, number })",
  "pr list": "client.pr.list({ repo })",
  "pr create": "client.pr.create({ repo, title, head })",
  "pr merge": "client.pr.merge({ repo, number, matchHeadSha })",
  "pr comment": "client.pr.comment({ repo, number, body })",
  "pr edit": "client.pr.edit({ repo, number })",
  "pr ready": "client.pr.ready({ repo, number })",
  "pr diff": "client.pr.diff({ repo, number })",
  "pr close": "client.pr.close({ repo, number })",
  "pr review": "client.pr.review({ repo, number, event })",
  "issue view": "client.issue.view({ repo, number })",
  "issue list": "client.issue.list({ repo })",
  "issue create": "client.issue.create({ repo, title })",
  "issue comment": "client.issue.comment({ repo, number, body })",
  "issue edit": "client.issue.edit({ repo, number })",
  "issue close": "client.issue.close({ repo, number })",
  "run view": "client.run.view({ repo, id })",
  "run list": "client.run.list({ repo })",
  "run rerun": "client.run.rerun({ repo, id })",
  "run watch": "client.run.wait({ repo, id })",
  "run cancel": "client.run.cancel({ repo, id })",
  "run download": "client.run.download({ repo, id })",
  "workflow run": "client.run.dispatch({ repo, workflow })",
  "release view": "client.release.view({ repo, tag })",
  "release list": "client.release.list({ repo })",
  "release create": "client.release.create({ repo, tag })",
  "repo view": "client.repo.view({ repo })",
  "repo clone": "client.repo.clone({ repo, dir })",
  "search issues": 'client.search.issues({ repo, query, type: "issue" })',
  "search prs": 'client.search.issues({ repo, query, type: "pr" })',
  "search code": "client.search.code({ repo, query })",
  api: "client.api.rest({ path })",
  "api graphql": "client.api.graphql({ query, variables })",
  "label list": "client.label.list({ repo })",
  "label create": "client.label.create({ repo, name })",
  "secret set": "client.secret.set({ repo, name, value })",
  "variable set": "client.variable.set({ repo, name, value })",
} as const satisfies Readonly<Record<string, string>>

const basename = (path: string): string => path.slice(Math.max(path.lastIndexOf("/"), path.lastIndexOf("\\")) + 1)
function skipWrapper(exe: string, argv: readonly string[]): readonly string[] {
  let rest = argv.slice(1)
  while (rest.length > 0 && (rest[0] as string).startsWith("-")) rest = rest.slice(1)
  return exe === "timeout" ? rest.slice(1) : rest
}
function ghOnly(args: readonly string[]): boolean {
  const [command, subcommand] = args.filter((arg) => !arg.startsWith("-"))
  return (
    command !== undefined &&
    (GH_ONLY_COMMANDS.has(command) || GH_ONLY_SUBCOMMANDS.has([command, subcommand ?? ""].join(" ")))
  )
}
function ghInvocationsInArgv(argv: readonly string[], depth: number): readonly (readonly string[])[] {
  let rest = argv
  let deliberateIdentity = false
  while (rest.length > 0) {
    const word = rest[0] as string
    if (ASSIGNMENT.test(word)) {
      deliberateIdentity ||= /^(?:GH_TOKEN|GITHUB_TOKEN)=/.test(word)
      rest = rest.slice(1)
      continue
    }
    if (SHELL_KEYWORDS.has(word)) {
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
      return script === undefined || deliberateIdentity || depth >= MAX_DEPTH
        ? []
        : shellSegments(script).flatMap((nested) => ghInvocationsInArgv(nested, depth + 1))
    }
    if (exe !== "gh" && exe !== "gh.exe") return []
    const args = rest.slice(1)
    return deliberateIdentity || ghOnly(args) ? [] : [args]
  }
  return []
}
function ghInvocationsInLine(line: string, depth = 0): readonly (readonly string[])[] {
  if (GITHUB_SKILL_PATH.test(line)) return []
  return shellSegments(line).flatMap((argv) => ghInvocationsInArgv(argv, depth))
}
function toolCallLines(toolName: string, input: Readonly<Record<string, unknown>>): readonly string[] {
  if (SHELL_TOOLS.has(toolName) && typeof input["command"] === "string") return [input["command"]]
  if (toolName === "eval" && typeof input["code"] === "string")
    return cellCommandLines(input["code"]).flatMap(({ lines }) => lines)
  return []
}
export function toolCallGhInvocations(
  toolName: string,
  input: Readonly<Record<string, unknown>>,
): readonly (readonly string[])[] {
  return toolCallLines(toolName, input).flatMap((line) => ghInvocationsInLine(line))
}
export function lineRunsGh(line: string, depth = 0): boolean {
  return ghInvocationsInLine(line, depth).length > 0
}
export function toolCallRunsGh(toolName: string, input: Readonly<Record<string, unknown>>): boolean {
  return toolCallGhInvocations(toolName, input).length > 0
}

export interface GithubSdkGuidanceData {
  readonly command: string
  readonly replacements: readonly string[]
}
export function githubSdkGuidanceData(
  toolName: string,
  input: Readonly<Record<string, unknown>>,
): GithubSdkGuidanceData | undefined {
  const invocation = toolCallGhInvocations(toolName, input)[0]
  if (invocation === undefined) return undefined
  const words = invocation.filter((arg) => !arg.startsWith("-"))
  const key = words.slice(0, 2).join(" ")
  const operation =
    GITHUB_SDK_OPERATIONS[key as keyof typeof GITHUB_SDK_OPERATIONS] ??
    (key.startsWith("api ") ? GITHUB_SDK_OPERATIONS.api : undefined)
  const replacements =
    operation === undefined
      ? GENERAL_SDK_GROUPS.has(words[0] ?? "")
        ? [GENERAL_GUIDANCE]
        : []
      : [formatOperation(operation, invocation)]
  return replacements.length === 0 ? undefined : { command: words.slice(0, 2).join(" "), replacements }
}
function formatOperation(operation: string, args: readonly string[]): string {
  const words = args.filter((arg) => !arg.startsWith("-"))
  const repoIndex = args.findIndex((arg) => arg === "--repo")
  const repo = repoIndex >= 0 ? args[repoIndex + 1] : "owner/name"
  const number = words.find((word, index) => index > 1 && /^\\d+$/.test(word))
  return operation
    .replace("repo", "repo: " + JSON.stringify(repo))
    .replace("number", "number: " + (number ?? "<number>"))
}
