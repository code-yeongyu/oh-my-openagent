import { isGithubCliReminderEnabled } from "@oh-my-opencode/omo-config-core"
import type { ComponentContext, OmoSenpiComponent, SenpiExtensionAPI } from "../../extension/types"
import {
  claimReceiptRuntimeLoadFailure,
  type ClaimReceiptRuntimeLoader,
  loadClaimReceiptRuntime,
} from "../claim-receipt/runtime-loader"
import { loadSenpiOmoConfig } from "../config-resolution"
import { GENERAL_GUIDANCE, githubSdkGuidanceData } from "./detect"

const TICK = String.fromCharCode(96)
export const GITHUB_CLI_REMINDER_TYPE = "omo-github-cli-reminder"
const CHECKED_TOOLS: ReadonlySet<string> = new Set(["bash", "powershell", "eval"])
const CELL_CALL_PREFIX = "codemode-"
const GH_WORD = /(?:^|[^\w.-])gh(?:\.exe)?(?![\w.-])/

interface ShellToolResult {
  readonly toolName: string
  readonly input: Readonly<Record<string, unknown>>
}
export interface GithubCliReminderComponentOptions {
  readonly loadEnabled?: (cwd: string) => boolean
  readonly loadRuntime?: ClaimReceiptRuntimeLoader
}
function defaultLoadEnabled(cwd: string): boolean {
  return isGithubCliReminderEnabled(loadSenpiOmoConfig({ cwd }).config)
}

export function createGithubCliReminderComponent(options: GithubCliReminderComponentOptions = {}): OmoSenpiComponent {
  const loadEnabled = options.loadEnabled ?? defaultLoadEnabled
  const loadRuntime = options.loadRuntime ?? loadClaimReceiptRuntime
  return {
    name: "github-cli-reminder",
    register(pi: SenpiExtensionAPI, ctx: ComponentContext): void {
      let loadFailureReported = false
      pi.on("tool_result", async (payload: unknown, eventCtx: unknown): Promise<void> => {
        const result = asShellToolResult(payload)
        if (result === undefined || !sessionListsGithubSkill(pi) || !loadEnabled(pi.cwd ?? process.cwd())) return
        let runsGh: boolean
        try {
          runsGh = (await loadRuntime()).toolCallRunsGh(result.toolName, result.input)
          loadFailureReported = false
        } catch (error) {
          if (!loadFailureReported)
            ctx.logger.warn("omo-senpi github-cli-reminder skipped a gh check", {
              cause: claimReceiptRuntimeLoadFailure(error instanceof Error ? error : new Error(String(error))),
            })
          loadFailureReported = true
          return
        }
        if (!runsGh) return
        const data = githubSdkGuidanceData(result.toolName, result.input)
        const skill = pi.getCommands?.().find((entry) => entry.source === "skill" && entry.name === "skill:github")
        const source = skill?.sourceInfo?.path
        if (data === undefined || typeof source !== "string" || !source.startsWith("/")) return
        // A message of its own, never text added to the result: models treat instructions inside tool output as
        // injected data and refuse them (#18195).
        await pi.sendMessage(
          {
            customType: GITHUB_CLI_REMINDER_TYPE,
            content: buildReminder(source, data.command, data.replacements),
            display: false,
          },
          { deliverAs: "steer" },
        )
        ctx.logger.info("omo-senpi github-cli-reminder injected", { sessionId: sessionKey(eventCtx) })
      })
    },
  }
}
function asShellToolResult(payload: unknown): ShellToolResult | undefined {
  if (!isRecord(payload) || payload["type"] !== "tool_result") return undefined
  const toolName = payload["toolName"]
  const input = payload["input"]
  if (typeof toolName !== "string" || !CHECKED_TOOLS.has(toolName) || !isRecord(input)) return undefined
  if (runsInsideCell(payload["toolCallId"])) return undefined
  const text = input[toolName === "eval" ? "code" : "command"]
  if (typeof text !== "string" || !GH_WORD.test(text)) return undefined
  return { toolName, input }
}
function runsInsideCell(toolCallId: unknown): boolean {
  return typeof toolCallId === "string" && toolCallId.startsWith(CELL_CALL_PREFIX)
}
function sessionListsGithubSkill(pi: SenpiExtensionAPI): boolean {
  return (
    pi
      .getCommands?.()
      .some(
        (entry) =>
          entry.source === "skill" &&
          entry.name === "skill:github" &&
          typeof entry.sourceInfo?.path === "string" &&
          entry.sourceInfo.path.startsWith("/"),
      ) ?? false
  )
}
function buildReminder(skillPath: string, command: string, replacements: readonly string[]): string {
  const skillDir = skillPath.replace(/SKILL\.md$/, "").replace(/[\\/]$/, "")
  const importLine = 'const { client } = await import("' + skillDir + '/scripts/sdk.ts")'
  const ran = TICK + "gh " + command + TICK
  const replacement =
    replacements[0] === GENERAL_GUIDANCE
      ? "It replaces " + ran + "."
      : "Replace " + ran + " with " + TICK + replacements.join("; ") + TICK + "."
  return [
    "<system-reminder>",
    "OmO: use the " + TICK + "github" + TICK + " skill SDK for GitHub work. " + replacement,
    "Import it in a js eval cell: " + TICK + importLine + TICK,
    "</system-reminder>",
  ].join("\n")
}
function sessionKey(eventCtx: unknown): string {
  if (!isRecord(eventCtx) || !isRecord(eventCtx["sessionManager"])) return "anonymous"
  const getSessionId = eventCtx["sessionManager"]["getSessionId"]
  if (typeof getSessionId !== "function") return "anonymous"
  const id: unknown = getSessionId.call(eventCtx["sessionManager"])
  return typeof id === "string" && id.length > 0 ? id : "anonymous"
}
function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value)
}
