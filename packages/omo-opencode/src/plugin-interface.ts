import type { PluginContext, PluginInterface, ToolsRecord } from "./plugin/types"
import type { OhMyOpenCodeConfig } from "./config"
import { isRecord } from "@oh-my-opencode/utils"

import { applyAgentVariant } from "./shared/agent-variant"
import { createChatParamsHandler } from "./plugin/chat-params"
import { createChatHeadersHandler } from "./plugin/chat-headers"
import { createChatMessageHandler } from "./plugin/chat-message"
import { createCommandExecuteBeforeHandler } from "./plugin/command-execute-before"
import { createMessagesTransformHandler } from "./plugin/messages-transform"
import { createSystemTransformHandler } from "./plugin/system-transform"
import { getUltraworkMessage } from "./hooks/keyword-detector/ultrawork"
import { createEventHandler } from "./plugin/event"
import { createToolDefinitionHandler } from "./plugin/tool-definition"
import { createToolExecuteAfterHandler } from "./plugin/tool-execute-after"
import { createToolExecuteBeforeHandler } from "./plugin/tool-execute-before"
import { showSkillSecurityNotice } from "./plugin/skill-security-notice"

import type { CreatedHooks } from "./create-hooks"
import type { Managers } from "./create-managers"
import { reconcileNativeModelPrompts } from "./agents/native-model-prompt"
import type { NativePromptContext } from "./agents/native-prompt-frame"
import { toolPromptSnippet } from "./agents/native-tool-snippet"
import { createSessionToolPermissionLookup } from "./plugin/session-tool-permissions"
import { rebaseSisyphusRuntimePrompt } from "./agents/sisyphus-runtime-prompt-reconciler"
import { validatePluginConfig } from "./config/validate"
import {
  assertDispatchAllowed,
  assertSessionlessDispatchAllowed,
  lastGoodAllowedProviders,
  setAllowedProvidersReader,
} from "./shared/delegation-allowed-providers"

export function createPluginInterface(args: {
  ctx: PluginContext
  pluginConfig: OhMyOpenCodeConfig
  /** The startup load that produced `pluginConfig` could not read or parse a config file. */
  pluginConfigUnreadable: boolean
  firstMessageVariantGate: {
    shouldOverride: (sessionID: string) => boolean
    markApplied: (sessionID: string) => void
    markSessionCreated: (sessionInfo: { id?: string; title?: string; parentID?: string } | undefined) => void
    clear: (sessionID: string) => void
  }
  managers: Managers
  hooks: CreatedHooks
  tools: ToolsRecord
}): PluginInterface {
  const { ctx, pluginConfig, pluginConfigUnreadable, firstMessageVariantGate, managers, hooks, tools } = args
  const toolSnippets = Object.fromEntries(
    Object.entries(tools).map(([name, definition]) => [name, toolPromptSnippet(definition.description)]),
  )
  const sessionToolPermissions = createSessionToolPermissionLookup(ctx)
  setAllowedProvidersReader(
    lastGoodAllowedProviders(
      { allowed: pluginConfig.task?.allowedProviders, unreadable: pluginConfigUnreadable },
      () => {
        const validation = validatePluginConfig(ctx.directory, process.env)
        return { allowed: validation.config.task?.allowedProviders, unreadable: validation.unreadable }
      },
    ),
  )
  const handleEvent = createEventHandler({
    ctx,
    pluginConfig,
    firstMessageVariantGate,
    managers,
    hooks,
  })

  return {
    tool: tools,

    "chat.params": async (input: unknown, output: unknown) => {
      const chatParamsInput = input as {
        sessionID?: unknown
        agent?: string | { name?: string }
        model?: { providerID?: unknown; modelID?: unknown; id?: unknown; capabilities?: unknown }
        message?: { variant?: string }
      }
      const agentName = typeof chatParamsInput.agent === "string" ? chatParamsInput.agent : chatParamsInput.agent?.name
      const providerID = chatParamsInput.model?.providerID
      const rawModelID = chatParamsInput.model?.modelID ?? chatParamsInput.model?.id
      const modelID = typeof rawModelID === "string" ? rawModelID : undefined
      if (typeof chatParamsInput.sessionID === "string") {
        await assertDispatchAllowed(ctx.client, {
          sessionID: chatParamsInput.sessionID,
          providerID: typeof providerID === "string" ? providerID : "",
          modelID: modelID ?? "",
        })
      } else {
        assertSessionlessDispatchAllowed()
      }
      if (chatParamsInput.message && typeof providerID === "string" && modelID !== undefined) {
        applyAgentVariant(pluginConfig, agentName, chatParamsInput.message, {
          providerID,
          modelID,
          runtimeModel: isRecord(chatParamsInput.model?.capabilities) ? chatParamsInput.model : undefined,
        })
      }
      const handler = createChatParamsHandler({
        client: ctx.client,
      })
      await handler(input, output)
    },

    "chat.headers": createChatHeadersHandler({ ctx }),

    "command.execute.before": createCommandExecuteBeforeHandler({
      directory: ctx.directory,
      hooks,
      mcpManager: managers.skillMcpManager,
      notify: (message) => showSkillSecurityNotice(ctx, message),
    }),

    "chat.message": createChatMessageHandler({
      ctx,
      pluginConfig,
      firstMessageVariantGate,
      hooks,
    }),

    "experimental.chat.messages.transform": createMessagesTransformHandler({
      hooks,
    }),

    "experimental.chat.system.transform": createSystemTransformHandler(
      pluginConfig.default_mode,
      getUltraworkMessage,
      hooks.keywordDetector,
      () => toolSnippets,
      sessionToolPermissions.lookup,
    ),

    config: async (config) => {
      await managers.configHandler(config)
      for (const agent of Object.values(config.agent ?? {})) {
        if (!agent || typeof agent.prompt !== "string") continue
        const rules: NonNullable<NativePromptContext["toolPermissions"]> = []
        for (const [pattern, enabled] of Object.entries(config.tools ?? {})) {
          rules.push({ pattern, permission: enabled ? "allow" : "deny" })
        }
        for (const permissions of [config.permission, agent.permission]) {
          for (const [pattern, permission] of Object.entries(permissions ?? {})) {
            if (permission === "allow" || permission === "ask" || permission === "deny") {
              rules.push({ pattern, permission })
            } else if (typeof permission === "object" && permission !== null) {
              for (const [scope, action] of Object.entries(permission)) {
                if (action === "allow" || action === "ask" || action === "deny") {
                  rules.push({ pattern, permission: action, scope })
                }
              }
            }
          }
        }
        for (const pattern of pluginConfig.disabled_tools ?? []) rules.push({ pattern, permission: "deny" })
        const rewrite = (prompt: string): string => {
          const system = [prompt]
          reconcileNativeModelPrompts(system, undefined, toolSnippets, rules)
          return system[0]
        }
        const rewritten = rewrite(agent.prompt)
        rebaseSisyphusRuntimePrompt(agent.prompt, rewritten, rewrite)
        agent.prompt = rewritten
      }
    },

    event: async (input) => {
      sessionToolPermissions.observe(input)
      await handleEvent(input)
    },

    "tool.definition": createToolDefinitionHandler({
      hooks,
      onDefinition: (name, description) => {
        // OpenCode defines this error handler but never exposes it as a model tool.
        if (name !== "invalid") toolSnippets[name] = toolPromptSnippet(description)
      },
    }),

    "tool.execute.before": createToolExecuteBeforeHandler({
      ctx,
      hooks,
      backgroundManager: managers.backgroundManager,
    }),

    "tool.execute.after": createToolExecuteAfterHandler({
      ctx,
      hooks,
    }),
  }
}
