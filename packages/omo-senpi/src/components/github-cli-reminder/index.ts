import { isGithubCliReminderEnabled } from "@oh-my-opencode/omo-config-core"

import type { ComponentContext, OmoSenpiComponent, SenpiExtensionAPI } from "../../extension/types"
import {
  claimReceiptRuntimeLoadFailure,
  type ClaimReceiptRuntimeLoader,
  loadClaimReceiptRuntime,
} from "../claim-receipt/runtime-loader"
import { loadSenpiOmoConfig } from "../config-resolution"
import { GENERAL_GUIDANCE, githubSdkReplacements } from "./detect"

const TICK = String.fromCharCode(96)
export const GITHUB_CLI_REMINDER =
  "<system-reminder>\n**STOP. SWITCH TO THE " +
  TICK +
  "github" +
  TICK +
  " SKILL SDK RIGHT NOW. RUNNING " +
  TICK +
  "gh <subcommand>" +
  TICK +
  " WAS A SERIOUS VIOLATION.**\n**REPLACE IT WITH:** " +
  TICK +
  "<typed operation for that subcommand>" +
  TICK +
  "\n**IMPORT:** " +
  TICK +
  "<the real import line with the resolved absolute path to the skill script>" +
  TICK +
  " in a js eval cell.\n**IF THE SDK LACKS SOMETHING OR BREAKS, REPORT IT TO OMO NOW** (issue on code-yeongyu/oh-my-openagent).\n</system-reminder>"

const CHECKED_TOOLS: ReadonlySet<string> = new Set(["bash", "powershell", "eval"])
const GH_WORD = /(?:^|[^\w.-])gh(?:\.exe)?(?![\w.-])/

interface ShellToolResult {
  readonly toolName: string
  readonly input: Readonly<Record<string, unknown>>
  readonly content: ReadonlyArray<Record<string, unknown>>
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
      pi.on(
        "tool_result",
        async (
          payload: unknown,
          eventCtx: unknown,
        ): Promise<{ content: ReadonlyArray<Record<string, unknown>> } | undefined> => {
          const result = asShellToolResult(payload)
          if (result === undefined || !sessionListsGithubSkill(pi) || !loadEnabled(pi.cwd ?? process.cwd()))
            return undefined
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
            return undefined
          }
          if (!runsGh) return undefined
          const replacements = githubSdkReplacements(result.toolName, result.input)
          if (replacements.length === 0) return undefined
          ctx.logger.info("omo-senpi github-cli-reminder injected", { sessionId: sessionKey(eventCtx) })
          return { content: [...result.content, { type: "text", text: githubSdkGuidance(pi, replacements) }] }
        },
      )
    },
  }
}

function asShellToolResult(payload: unknown): ShellToolResult | undefined {
  if (!isRecord(payload) || payload["type"] !== "tool_result") return undefined
  const toolName = payload["toolName"]
  const input = payload["input"]
  if (typeof toolName !== "string" || !CHECKED_TOOLS.has(toolName) || !isRecord(input)) return undefined
  const text = input[toolName === "eval" ? "code" : "command"]
  if (typeof text !== "string" || !GH_WORD.test(text)) return undefined
  const content = Array.isArray(payload["content"]) ? payload["content"].filter(isRecord) : []
  return { toolName, input, content }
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

function githubSdkGuidance(pi: SenpiExtensionAPI, replacements: readonly string[]): string {
  const skill = pi.getCommands?.().find((entry) => entry.source === "skill" && entry.name === "skill:github")
  const source = skill?.sourceInfo?.path
  if (typeof source !== "string" || !source.startsWith("/")) return ""
  const root = source.replace(/[\\/]skills[\\/]github[\\/]SKILL\.md$/, "")
  const importLine = 'import { client, surface } from "' + root + '/scripts/sdk.ts"'
  const replacement = replacements[0] === GENERAL_GUIDANCE ? undefined : replacements.join("; ")
  return [
    "<system-reminder>",
    "**STOP. SWITCH TO THE " +
      TICK +
      "github" +
      TICK +
      " SKILL SDK RIGHT NOW. RUNNING " +
      TICK +
      "gh <subcommand>" +
      TICK +
      " WAS A SERIOUS VIOLATION.**",
    ...(replacement === undefined ? [] : ["**REPLACE IT WITH:** " + TICK + replacement + TICK]),
    "**IMPORT:** " + TICK + importLine + TICK + " in a js eval cell.",
    "**IF THE SDK LACKS SOMETHING OR BREAKS, REPORT IT TO OMO NOW** (issue on code-yeongyu/oh-my-openagent).",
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
