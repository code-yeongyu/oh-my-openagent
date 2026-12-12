import { isGithubCliReminderEnabled } from "@oh-my-opencode/omo-config-core"

import type { ComponentContext, OmoSenpiComponent, SenpiExtensionAPI } from "../../extension/types"
import {
  claimReceiptRuntimeLoadFailure,
  type ClaimReceiptRuntimeLoader,
  loadClaimReceiptRuntime,
} from "../claim-receipt/runtime-loader"
import { loadSenpiOmoConfig } from "../config-resolution"

export const GITHUB_CLI_REMINDER = [
  "<system-reminder>",
  "**USE THE BUILT-IN `github` SKILL, NOT THE `gh` CLI.** Load skill `github` and call its SDK. **IF THE SKILL LACKS SOMETHING OR BREAKS, REPORT IT TO OMO NOW** (issue on code-yeongyu/oh-my-openagent).",
  "</system-reminder>",
].join("\n")

const CHECKED_TOOLS: ReadonlySet<string> = new Set(["bash", "powershell", "eval"])
// Cheap entry-bundle prefilter: only a `gh` word sends the call to the shell parser in the claim-receipt sidecar.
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

/**
 * Appends one short reminder to the result of a bash or eval call that ran the `gh` CLI: use the built-in `github`
 * skill instead, and report what the skill lacks to omo. Never blocks the command; at most once per agent run.
 * Only a session whose skill listing holds `github` is reminded: `disabled_skills`, an `enabled_skills` allow-list
 * or a missing bundled skills root leaves it out, and a host that cannot list skills cannot show it is there (#16602).
 */
export function createGithubCliReminderComponent(options: GithubCliReminderComponentOptions = {}): OmoSenpiComponent {
  const loadEnabled = options.loadEnabled ?? defaultLoadEnabled
  const loadRuntime = options.loadRuntime ?? loadClaimReceiptRuntime
  return {
    name: "github-cli-reminder",
    register(pi: SenpiExtensionAPI, ctx: ComponentContext): void {
      const remindedSessions = new Set<string>()
      let loadFailureReported = false

      pi.on("agent_start", (_payload: unknown, eventCtx: unknown): void => {
        remindedSessions.delete(sessionKey(eventCtx))
      })

      pi.on("session_shutdown", (_payload: unknown, eventCtx: unknown): void => {
        remindedSessions.delete(sessionKey(eventCtx))
      })

      pi.on(
        "tool_result",
        async (
          payload: unknown,
          eventCtx: unknown,
        ): Promise<{ content: ReadonlyArray<Record<string, unknown>> } | undefined> => {
          const key = sessionKey(eventCtx)
          if (remindedSessions.has(key)) return undefined
          const result = asShellToolResult(payload)
          if (result === undefined) return undefined
          let runsGh: boolean
          try {
            runsGh = (await loadRuntime()).toolCallRunsGh(result.toolName, result.input)
            loadFailureReported = false
          } catch (error) {
            if (!loadFailureReported)
              ctx.logger.warn("omo-senpi github-cli-reminder skipped a gh check", {
                cause: claimReceiptRuntimeLoadFailure(error),
              })
            loadFailureReported = true
            return undefined
          }
          if (!runsGh || remindedSessions.has(key)) return undefined
          if (!sessionListsGithubSkill(pi)) return undefined
          if (!loadEnabled(pi.cwd ?? process.cwd())) return undefined
          remindedSessions.add(key)
          ctx.logger.info("omo-senpi github-cli-reminder injected", { sessionId: key })
          return { content: [...result.content, { type: "text", text: GITHUB_CLI_REMINDER }] }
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
  return pi.getCommands?.().some((entry) => entry.source === "skill" && entry.name === "skill:github") ?? false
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
