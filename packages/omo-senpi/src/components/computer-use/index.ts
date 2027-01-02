import type { ChildFactory } from "@oh-my-opencode/senpi-desktop-service"
import {
  COMPUTER_ACTIONS_TOOL_NAME,
  COMPUTER_SKILL_NAME,
  COMPUTER_COMMAND_USAGE,
  COMPUTER_SUBCOMMANDS,
  COMPUTER_TOOL_NAME,
  type ComputerHostContext,
  type ComputerSettings,
  computerActionsPermissionParser,
  computerActionsToolDefinition,
  computerPermissionParser,
  computerToolDefinition,
  isSupportedHost,
  materializeComputerSkill,
  runComputerCommand,
} from "@oh-my-opencode/senpi-desktop-tool/registration"

import type { ComponentContext, OmoSenpiComponent, SenpiExtensionAPI } from "../../extension/types"
import { contributeSkill } from "../bundled-skills/contributed-skill"
import { loadSenpiOmoConfig } from "../config-resolution"
import type { ComputerUseTelemetryObservers } from "../telemetry/omo-native-computer-use"
import {
  type ComputerHostApi,
  type ComputerUseRuntime,
  type ComputerUseRuntimeModule,
  createComputerRuntimeLoader,
} from "./runtime-loader"
import { resolveOmoComputerSettings } from "./settings"
import { watchFullAccess } from "./full-access"
import {
  computerFailureText,
  initialComputerState,
  skillStatusLine,
  toolActivatedNames,
  hostLifecycleSource,
  type ComputerLifecycleSource,
  wireComputerControlEvents,
} from "./registration-support"
import { createComputerUseTelemetry } from "./telemetry"
import { wireComputerPermissionEvents } from "./permission-events"
import {
  type ComputerEvalAdmissionProvider,
  type ComputerEvalBindingHost,
  getComputerEvalBindingHost,
} from "./eval-binding"
import type { registerComputerEval } from "./eval-registration"

type ComputerExecute = ComputerUseRuntime["computerTool"]["execute"]
type ComputerActionsExecute = ComputerUseRuntime["computerActionsTool"]["execute"]

export const COMPUTER_USE_COMPONENT_NAME = "computer-use"
export type ComputerUnavailableReason = "unsupported_host" | "host_api_missing" | "disabled" | "invalid_settings"

export const COMPUTER_UNAVAILABLE_MESSAGE = {
  unsupported_host: "Computer use isn't supported on this system.",
  host_api_missing: "This omo release can't run computer use. Run `omo update`, then start a new session.",
  disabled: "Computer use is off. Set computer.enabled in omo.json, then start a new session.",
  invalid_settings: "Computer use is off: its settings in omo.json are invalid. Fix them, then start a new session.",
} as const satisfies Record<ComputerUnavailableReason, string>

/** Computer use as this session has it: the eval binding, or the tools without one. */
interface AvailableComputer {
  readonly host: ComputerHostApi
  readonly settings: ComputerSettings
  readonly binding?: { readonly register: typeof registerComputerEval; readonly host: ComputerEvalBindingHost }
}

interface CommandContext extends ComputerHostContext {
  readonly hasUI: boolean
  readonly ui: { notify(message: string, level: "info" | "warning" | "error"): void }
}

export interface ComputerUseComponentOptions {
  /**
   * Registers the consent-gated eval binding (`registerComputerEval`) in place of the tools. The composer passes it,
   * so the entry every session loads does not carry the kernels' source.
   */
  readonly registerEval?: typeof registerComputerEval
  readonly platform?: string
  /** Environment for reading `disabled_skills`; defaults to `process.env`. */
  readonly env?: Record<string, string | undefined>
  /** Starts the engine child; `enginePath` is `computer.engine_path` (`undefined`: the located binary). */
  readonly engineChild?: (enginePath: string | undefined) => ChildFactory
  readonly loadSettings?: (cwd: string, platform: string) => ComputerSettings
  readonly telemetryObservers?: ComputerUseTelemetryObservers
  /** Imports the implementation entry; the default is `#omo-computer-use-runtime`, on first use only. */
  readonly loadRuntime?: () => Promise<ComputerUseRuntimeModule>
  /** OmO-owned host admission for eval bindings; never inferred from the upstream Senpi `pi`. */
  readonly evalAdmission?: ComputerEvalAdmissionProvider
  /** Run end and close of the session holding the grant; a hand of a split session passes its scope's source. */
  readonly lifecycle?: (pi: SenpiExtensionAPI) => ComputerLifecycleSource
}

function hostApi(pi: SenpiExtensionAPI): ComputerHostApi | undefined {
  const candidate = pi as SenpiExtensionAPI & Partial<ComputerHostApi>
  if (
    typeof candidate.getActiveTools !== "function" ||
    typeof candidate.setActiveTools !== "function" ||
    typeof candidate.executeTool !== "function"
  ) {
    return undefined
  }
  const getActiveTools = candidate.getActiveTools
  const setActiveTools = candidate.setActiveTools
  const executeTool = candidate.executeTool
  return {
    getActiveTools: () => getActiveTools.call(candidate),
    setActiveTools: (names) => setActiveTools.call(candidate, names),
    executeTool: (name, params, options) => executeTool.call(candidate, name, params, options),
  }
}

function defaultLoadSettings(cwd: string, platform: string): ComputerSettings {
  return resolveOmoComputerSettings(loadSenpiOmoConfig({ cwd }).config.computer, platform)
}

/**
 * Desktop computer use: the search-exposed `computer` tool (with its `kernelPrelude` and read/exec
 * `permissionParser`), `computer_actions` behind `computer.cua_adapter`, `/computer`, and the skill.
 * Registration happens at extension load so tool_search indexes the tool at session_start; nothing
 * starts until the tool is activated (a by-name call, `setActiveTools`, or `/computer on`).
 * The implementation (desktop service, engine child, handle, `execute`) is a separate entry imported
 * on the first `/computer`, tool activation, or tool call, so a session that never uses the desktop
 * does not load or evaluate it (#9113).
 */
export function createComputerUseComponent(options: ComputerUseComponentOptions = {}): OmoSenpiComponent {
  const platform = options.platform ?? process.platform
  const loadSettings = options.loadSettings ?? defaultLoadSettings
  const loadRuntime = options.loadRuntime ?? (() => import("#omo-computer-use-runtime"))
  const telemetry = createComputerUseTelemetry({
    platform,
    ...(options.telemetryObservers === undefined ? {} : { observers: options.telemetryObservers }),
  })

  return {
    name: COMPUTER_USE_COMPONENT_NAME,
    register(pi: SenpiExtensionAPI, ctx: ComponentContext): void {
      const reportPermission = wireComputerPermissionEvents(pi, options.env ?? process.env, ctx.logger)
      const api = hostApi(pi)
      const availability = ((): AvailableComputer | ComputerUnavailableReason => {
        if (!isSupportedHost(platform)) return "unsupported_host"
        if (api === undefined) {
          ctx.logger.warn("computer-use skipped: host lacks getActiveTools/setActiveTools/executeTool", {
            component: COMPUTER_USE_COMPONENT_NAME,
          })
          return "host_api_missing"
        }
        let settings: ComputerSettings
        try {
          settings = loadSettings(pi.cwd ?? process.cwd(), platform)
        } catch (error) {
          ctx.logger.warn("computer-use skipped: invalid computer settings", {
            component: COMPUTER_USE_COMPONENT_NAME,
            error: error instanceof Error ? error.message : String(error),
          })
          return "invalid_settings"
        }
        if (!settings.enabled) return "disabled"
        // The user's way back from the binding. It is the only one: a computer that lacks something says so instead.
        if (options.registerEval === undefined || settings.previousTool) return { host: api, settings }
        const evalHost = getComputerEvalBindingHost(pi)
        if (evalHost !== undefined) {
          return { host: api, settings, binding: { register: options.registerEval, host: evalHost } }
        }
        ctx.logger.warn("computer-use skipped: host lacks eval binding API", {
          component: COMPUTER_USE_COMPONENT_NAME,
        })
        return "host_api_missing"
      })()
      const available = typeof availability === "string" ? undefined : availability

      const state = initialComputerState()
      const lifecycle = (options.lifecycle ?? hostLifecycleSource)(pi)
      const evalComputer = available?.binding?.register({
        pi,
        host: available.binding.host,
        settings: available.settings,
        loadRuntime,
        admission: options.evalAdmission,
        lifecycle,
        log: ctx.logger,
        env: options.env ?? process.env,
      })
      const runtime =
        available === undefined || evalComputer !== undefined
          ? undefined
          : createComputerRuntimeLoader({
              loadRuntime,
              host: available.host,
              settings: available.settings,
              engineChild: options.engineChild,
              onPermissionRequired: reportPermission,
              fullAccess: watchFullAccess(pi),
              onEngineError: (code) => {
                if (state.telemetryContext !== undefined)
                  telemetry.engineError(state.telemetryContext, code, state.backend)
              },
            })
      wireComputerControlEvents(lifecycle, runtime)

      pi.registerCommand("computer", {
        description: "Computer use (experimental): on, off, status, stop, or resume (stop and resume are user-only)",
        argumentHint: COMPUTER_SUBCOMMANDS.join("|"),
        getArgumentCompletions: (prefix: string) =>
          COMPUTER_SUBCOMMANDS.filter((name) => name.startsWith(prefix.trim())).map((name) => ({
            value: name,
            label: name,
          })),
        handler: async (args: string, commandCtx: CommandContext) => {
          if (typeof availability === "string") {
            commandCtx.ui.notify(COMPUTER_UNAVAILABLE_MESSAGE[availability], "warning")
            return
          }
          const command = args.trim().toLowerCase() || "status"
          state.telemetryContext = commandCtx
          try {
            if (evalComputer !== undefined) {
              commandCtx.ui.notify(await evalComputer.command(args), "info")
              return
            }
            if (available === undefined || runtime === undefined) return
            const { handle, service, describeEngineSource, describeEnginePermissions } = await runtime.load()
            const wasActive = handle.active
            const text = await runComputerCommand(args, handle, commandCtx)
            if (command === "on" && !wasActive && handle.active && !state.activationReported) {
              state.activationReported = true
              const capabilities = await service.capabilities()
              state.backend = capabilities.backend
              telemetry.activation({
                context: commandCtx,
                active: true,
                source: "command_on",
                backend: capabilities.backend,
              })
              telemetry.osPermissions(commandCtx, capabilities)
            } else if (command === "off" && wasActive && !handle.active) {
              state.activationReported = false
              telemetry.activation({
                context: commandCtx,
                active: false,
                source: "command_off",
                backend: state.backend,
              })
            }
            if (command !== "status") {
              commandCtx.ui.notify(text, text === COMPUTER_COMMAND_USAGE ? "warning" : "info")
              return
            }
            const prelude = available.host.getActiveTools().includes(COMPUTER_TOOL_NAME) ? "active" : "inactive"
            const source = describeEngineSource(available.settings.enginePath, options.env ?? process.env, { platform })
            const permissions = handle.running
              ? ""
              : `\n${await describeEnginePermissions(available.settings.enginePath, options.env ?? process.env, { platform })}`
            const status = `${text}\nengine: ${service.engineState}${service.engineState === "not started" ? ` (${source})` : ""}\nprelude: ${prelude}${skillStatusLine(state.skill)}\nengine source: ${source}${permissions}`
            commandCtx.ui.notify(status, "info")
            if (commandCtx.hasUI === false) process.stderr.write(`${status}\n`)
          } catch (error) {
            if (!(error instanceof Error)) throw error
            commandCtx.ui.notify(`/computer ${args.trim()}: ${computerFailureText(error)}`, "error")
          }
        },
      })

      if (available === undefined || runtime === undefined) return
      const env = options.env ?? process.env
      contributeSkill({ pi, name: COMPUTER_SKILL_NAME, path: () => materializeComputerSkill(), env }, (skill) => {
        state.skill = skill
      })
      pi.registerTool({
        ...computerToolDefinition,
        async execute(...args: Parameters<ComputerExecute>): ReturnType<ComputerExecute> {
          return (await runtime.load()).computerTool.execute(...args)
        },
        permissionParser: (input: Record<string, unknown>, cwd: string) =>
          computerPermissionParser(COMPUTER_TOOL_NAME, input, cwd),
      })
      if (available.settings.cuaAdapter) {
        pi.registerTool({
          ...computerActionsToolDefinition,
          async execute(...args: Parameters<ComputerActionsExecute>): ReturnType<ComputerActionsExecute> {
            return (await runtime.load()).computerActionsTool.execute(...args)
          },
          permissionParser: (input: Record<string, unknown>, cwd: string) =>
            computerActionsPermissionParser(COMPUTER_ACTIONS_TOOL_NAME, input, cwd),
        })
      }

      pi.on("session_start", (_payload, eventCtx) => {
        state.telemetryContext = eventCtx
      })
      pi.on("tool_execution_start", (payload, eventCtx) => {
        if (telemetry.toolExecutionStarted(payload)) state.telemetryContext = eventCtx
      })
      pi.on("tool_activated", async (payload, eventCtx) => {
        const activated = toolActivatedNames(payload)
        if (!activated.includes(COMPUTER_TOOL_NAME) && !activated.includes(COMPUTER_ACTIONS_TOOL_NAME)) return
        const { handle, service } = await runtime.load()
        if (handle.active) return
        state.telemetryContext = eventCtx
        await handle.activate(eventCtx as ComputerHostContext)
        if (state.activationReported) return
        state.activationReported = true
        const capabilities = await service.capabilities().catch((error: unknown) => {
          state.activationReported = false
          throw error
        })
        state.backend = capabilities.backend
        telemetry.activation({
          context: eventCtx,
          active: true,
          source: "tool_call",
          backend: capabilities.backend,
        })
        telemetry.osPermissions(eventCtx, capabilities)
      })
      pi.on("tool_execution_end", (payload, eventCtx) => {
        telemetry.permissionTierDenied(payload, state.telemetryContext ?? eventCtx, state.backend)
      })
      pi.on("message_end", (payload, eventCtx) => {
        telemetry.permissionTierDenied(payload, state.telemetryContext ?? eventCtx, state.backend)
      })
    },
  }
}
