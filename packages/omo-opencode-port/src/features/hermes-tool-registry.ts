// Hermes-parity reimplementation (Nous Research Hermes Agent, MIT).
// Source behavior: `hermes-agent` tools/registry.py (_TOOL_MODULES ordered
// tuple, 38 modules), tools/toolsets.py (_HERMES_CORE_TOOLS; kanban_schedule
// registered but absent from the core list, preserved here as
// registered=true / inCoreToolset=false), plugins/web/xai (x_search,
// xai_video_edit, xai_video_extend), plugins/video_gen/xai,
// plugins/platforms/a2a/tools.py (5 a2a tools), tools/message_agent_tool.py
// (message_agent injected-only, never registered; FAN_OUT_MAX=8).
// W5 rows H040-H108 (T01-T69): 69 model-callable names = 68 registered +
// 1 injected-only (message_agent). Ordering follows the Hermes
// _TOOL_MODULES order. This microlith is the central registry object; the
// per-group microliths own the tool claims (census counts claims), this
// feature claims no tools itself and provides the "hermes-tool-registry"
// service plus registration into the W4 dispatch funnel when present.

import { defineFeature, type FeatureContext, type MicroFeature } from "../kernel/micro-feature.ts"
import type { HermesDispatchHandler, HermesToolEntry } from "./hermes-dispatch.ts"
import {
  createHermesFilesHandlers,
  HERMES_FILES_SCHEMAS,
  type HermesFilesDeps,
} from "./hermes-tools-files.ts"
import {
  createHermesWebMediaHandlers,
  HERMES_WEB_MEDIA_SCHEMAS,
  type HermesWebMediaDeps,
} from "./hermes-tools-web-media.ts"
import {
  createHermesSkillsMemoryHandlers,
  HERMES_SKILLS_MEMORY_SCHEMAS,
  type HermesSkillsMemoryDeps,
} from "./hermes-tools-skills-memory.ts"
import {
  createHermesDelegationHandlers,
  HERMES_DELEGATION_SCHEMAS,
  hermesDelegateTaskSchemaDef,
  HERMES_EXECUTE_CODE_SELF_CHECKED_ARGS,
} from "./hermes-tools-delegation.ts"
import {
  createHermesKanbanHandlers,
  HERMES_KANBAN_SCHEMAS,
  HERMES_KANBAN_TOOL_NAMES,
} from "./hermes-tools-kanban.ts"
import {
  createHermesTerminalHandlers,
  HERMES_TERMINAL_SCHEMAS,
  type HermesTerminalDeps,
} from "./hermes-tools-terminal.ts"
import {
  createHermesDesktopHandlers,
  HERMES_DESKTOP_SCHEMAS,
  type HermesDesktopDeps,
} from "./hermes-tools-desktop.ts"
import {
  createHermesA2aHandlers,
  createHermesMessageAgentHandler,
  hermesMessageAgentSchema,
  HERMES_A2A_SCHEMAS,
  type HermesA2aDeps,
} from "./hermes-tools-a2a.ts"

export interface HermesToolDefinitionEntry {
  name: string
  description: string
  /** JSON-Schema parameters object ({type:"object", properties, required}). */
  parameters: Record<string, unknown>
  /** Full served schema object {name, description, parameters}. */
  schema: { name: string; description: string; parameters: Record<string, unknown> }
  handler: HermesDispatchHandler
  /** Hermes toolset/group this tool belongs to. */
  group: string
  toolset: string
  registered: boolean
  injectedOnly: boolean
  /** In _HERMES_CORE_TOOLS (kanban_schedule is the preserved anomaly: false). */
  inCoreToolset: boolean
  /** 0-based position in Hermes _TOOL_MODULES order. */
  order: number
  selfCheckedArgs?: readonly string[]
  compatArgs?: readonly string[]
  writeKind?: "memory" | "skill" | "context-file"
}

export interface HermesToolRegistryDeps {
  files?: HermesFilesDeps
  webMedia?: HermesWebMediaDeps
  skillsMemory?: HermesSkillsMemoryDeps
  delegation?: import("./hermes-tools-delegation.ts").HermesDelegationDeps
  kanban?: import("./hermes-tools-kanban.ts").HermesKanbanDeps
  terminal?: HermesTerminalDeps
  desktop?: HermesDesktopDeps
  a2a?: HermesA2aDeps
}

type SchemaLike = { name: string; description: string; parameters: Record<string, unknown> }

export function buildHermesToolDefinitions(deps: HermesToolRegistryDeps = {}): HermesToolDefinitionEntry[] {
  const files = createHermesFilesHandlers(deps.files ?? {})
  const webMedia = createHermesWebMediaHandlers(deps.webMedia ?? {})
  const skillsMemory = createHermesSkillsMemoryHandlers(deps.skillsMemory ?? {})
  const delegationDeps = deps.delegation ?? {}
  const delegation = createHermesDelegationHandlers(delegationDeps)
  const delegationSchemas: Record<string, SchemaLike> = {
    ...HERMES_DELEGATION_SCHEMAS,
    delegate_task: hermesDelegateTaskSchemaDef({
      maxConcurrentChildren: delegationDeps.maxConcurrentChildren ?? 3,
      spawnDepth: delegationDeps.spawnDepth ?? 0,
      ...(delegationDeps.independentCompletions !== undefined ? { independentCompletions: delegationDeps.independentCompletions } : {}),
    }),
  }
  const kanban = createHermesKanbanHandlers(deps.kanban ?? {})
  const terminal = createHermesTerminalHandlers(deps.terminal ?? {})
  const desktop = createHermesDesktopHandlers(deps.desktop ?? {})
  const a2a = createHermesA2aHandlers(deps.a2a ?? {})
  const messageAgent = createHermesMessageAgentHandler(deps.a2a ?? {})

  const rows: Array<{
    name: string
    group: string
    schema: SchemaLike
    handler: HermesDispatchHandler
    registered?: boolean
    inCoreToolset?: boolean
    selfCheckedArgs?: readonly string[]
    compatArgs?: readonly string[]
    writeKind?: HermesToolDefinitionEntry["writeKind"]
  }> = []
  const push = (row: (typeof rows)[number]): void => {
    rows.push(row)
  }

  // Hermes _TOOL_MODULES order (tools/registry.py lines 87+), then bundled
  // plugins, then the injected-only surface last.
  push({ name: "annotate_preview", group: "desktop_ui", schema: HERMES_DESKTOP_SCHEMAS["annotate_preview"]!, handler: desktop["annotate_preview"]! })
  push({ name: "browser_cdp", group: "browser-cdp", schema: HERMES_DESKTOP_SCHEMAS["browser_cdp"]!, handler: desktop["browser_cdp"]! })
  push({ name: "browser_dialog", group: "browser-cdp", schema: HERMES_DESKTOP_SCHEMAS["browser_dialog"]!, handler: desktop["browser_dialog"]! })
  push({ name: "browser_exec", group: "browser-use", schema: HERMES_DESKTOP_SCHEMAS["browser_exec"]!, handler: desktop["browser_exec"]! })
  push({ name: "browser_vault", group: "browser", schema: HERMES_DESKTOP_SCHEMAS["browser_vault"]!, handler: desktop["browser_vault"]! })
  push({ name: "clarify", group: "inline", schema: HERMES_SKILLS_MEMORY_SCHEMAS["clarify"]!, handler: skillsMemory["clarify"]! })
  push({ name: "close_terminal", group: "desktop_ui", schema: HERMES_TERMINAL_SCHEMAS["close_terminal"]!, handler: terminal["close_terminal"]! })
  push({ name: "execute_code", group: "code_execution", schema: delegationSchemas["execute_code"]!, handler: delegation["execute_code"]!, selfCheckedArgs: [...HERMES_EXECUTE_CODE_SELF_CHECKED_ARGS] })
  push({ name: "computer_use", group: "computer_use", schema: HERMES_DESKTOP_SCHEMAS["computer_use"]!, handler: desktop["computer_use"]! })
  push({ name: "manage_connections", group: "connections", schema: HERMES_DESKTOP_SCHEMAS["manage_connections"]!, handler: desktop["manage_connections"]! })
  push({ name: "manage_catalog", group: "catalog", schema: HERMES_DESKTOP_SCHEMAS["manage_catalog"]!, handler: desktop["manage_catalog"]! })
  push({ name: "cronjob_manage", group: "cronjob", schema: delegationSchemas["cronjob_manage"]!, handler: delegation["cronjob_manage"]! })
  push({ name: "delegate_task", group: "delegation", schema: delegationSchemas["delegate_task"]!, handler: delegation["delegate_task"]! })
  push({ name: "discord", group: "discord", schema: HERMES_A2A_SCHEMAS["discord"]!, handler: a2a["discord"]! })
  push({ name: "discord_admin", group: "discord_admin", schema: HERMES_A2A_SCHEMAS["discord_admin"]!, handler: a2a["discord_admin"]! })
  push({ name: "drive_preview", group: "desktop_ui", schema: HERMES_DESKTOP_SCHEMAS["drive_preview"]!, handler: desktop["drive_preview"]! })
  for (const name of ["read_file", "write_file", "patch", "search_files"] as const) {
    push({ name, group: "file", schema: HERMES_FILES_SCHEMAS[name]!, handler: files[name]! })
  }
  push({ name: "focus_pane", group: "desktop_ui", schema: HERMES_DESKTOP_SCHEMAS["focus_pane"]!, handler: desktop["focus_pane"]! })
  push({ name: "image_generate", group: "media", schema: HERMES_WEB_MEDIA_SCHEMAS["image_generate"]!, handler: webMedia["image_generate"]! })
  for (const name of HERMES_KANBAN_TOOL_NAMES) {
    push({
      name,
      group: "kanban",
      schema: HERMES_KANBAN_SCHEMAS[name]!,
      handler: kanban[name]!,
      selfCheckedArgs: ["task_id", "reason", "summary", "title", "assignee"],
      ...(name === "kanban_schedule" ? { inCoreToolset: false } : {}),
      ...(name === "kanban_attach_url" ? { compatArgs: ["title"] } : {}),
    })
  }
  push({ name: "memory", group: "inline", schema: HERMES_SKILLS_MEMORY_SCHEMAS["memory"]!, handler: skillsMemory["memory"]!, writeKind: "memory" })
  push({ name: "desktop_preview", group: "desktop_ui", schema: HERMES_DESKTOP_SCHEMAS["desktop_preview"]!, handler: desktop["desktop_preview"]! })
  push({ name: "process_manage", group: "terminal", schema: HERMES_TERMINAL_SCHEMAS["process_manage"]!, handler: terminal["process_manage"]! })
  push({ name: "desktop_project", group: "project", schema: HERMES_DESKTOP_SCHEMAS["desktop_project"]!, handler: desktop["desktop_project"]! })
  push({ name: "react_to_message", group: "desktop_ui", schema: HERMES_DESKTOP_SCHEMAS["react_to_message"]!, handler: desktop["react_to_message"]! })
  push({ name: "read_terminal", group: "desktop_ui", schema: HERMES_TERMINAL_SCHEMAS["read_terminal"]!, handler: terminal["read_terminal"]! })
  push({ name: "read_window_below", group: "desktop_ui", schema: HERMES_DESKTOP_SCHEMAS["read_window_below"]!, handler: desktop["read_window_below"]! })
  push({ name: "session_search", group: "inline", schema: HERMES_SKILLS_MEMORY_SCHEMAS["session_search"]!, handler: skillsMemory["session_search"]! })
  push({ name: "set_theme", group: "desktop_ui", schema: HERMES_DESKTOP_SCHEMAS["set_theme"]!, handler: desktop["set_theme"]! })
  push({ name: "setup_beat", group: "onboarding", schema: HERMES_DESKTOP_SCHEMAS["setup_beat"]!, handler: desktop["setup_beat"]! })
  push({ name: "skill_manage", group: "skills", schema: HERMES_SKILLS_MEMORY_SCHEMAS["skill_manage"]!, handler: skillsMemory["skill_manage"]!, writeKind: "skill" })
  push({ name: "skills_list", group: "skills", schema: HERMES_SKILLS_MEMORY_SCHEMAS["skills_list"]!, handler: skillsMemory["skills_list"]! })
  push({ name: "skill_view", group: "skills", schema: HERMES_SKILLS_MEMORY_SCHEMAS["skill_view"]!, handler: skillsMemory["skill_view"]! })
  push({ name: "terminal", group: "terminal", schema: HERMES_TERMINAL_SCHEMAS["terminal"]!, handler: terminal["terminal"]! })
  push({ name: "show_tip", group: "desktop_ui", schema: HERMES_DESKTOP_SCHEMAS["show_tip"]!, handler: desktop["show_tip"]! })
  push({ name: "todo_list", group: "inline", schema: HERMES_SKILLS_MEMORY_SCHEMAS["todo_list"]!, handler: skillsMemory["todo_list"]! })
  push({ name: "gui_tour", group: "desktop_ui", schema: HERMES_DESKTOP_SCHEMAS["gui_tour"]!, handler: desktop["gui_tour"]! })
  push({ name: "text_to_speech", group: "tts", schema: HERMES_WEB_MEDIA_SCHEMAS["text_to_speech"]!, handler: webMedia["text_to_speech"]! })
  push({ name: "video_generate", group: "video_gen", schema: HERMES_WEB_MEDIA_SCHEMAS["video_generate"]!, handler: webMedia["video_generate"]! })
  push({ name: "vision_analyze", group: "vision", schema: HERMES_WEB_MEDIA_SCHEMAS["vision_analyze"]!, handler: webMedia["vision_analyze"]! })
  push({ name: "video_analyze", group: "video", schema: HERMES_WEB_MEDIA_SCHEMAS["video_analyze"]!, handler: webMedia["video_analyze"]! })
  push({ name: "web_search", group: "web", schema: HERMES_WEB_MEDIA_SCHEMAS["web_search"]!, handler: webMedia["web_search"]! })
  push({ name: "web_extract", group: "web", schema: HERMES_WEB_MEDIA_SCHEMAS["web_extract"]!, handler: webMedia["web_extract"]! })
  // Bundled plugins (auto-loaded, not in _TOOL_MODULES).
  push({ name: "x_search", group: "x_search", schema: HERMES_WEB_MEDIA_SCHEMAS["x_search"]!, handler: webMedia["x_search"]! })
  push({ name: "xai_video_edit", group: "video_gen", schema: HERMES_WEB_MEDIA_SCHEMAS["xai_video_edit"]!, handler: webMedia["xai_video_edit"]! })
  push({ name: "xai_video_extend", group: "video_gen", schema: HERMES_WEB_MEDIA_SCHEMAS["xai_video_extend"]!, handler: webMedia["xai_video_extend"]! })
  for (const name of ["a2a_discover", "a2a_call", "a2a_list", "a2a_history", "a2a_orchestrate"] as const) {
    push({ name, group: "a2a", schema: HERMES_A2A_SCHEMAS[name]!, handler: a2a[name]! })
  }
  // Injected-only: never registered, never in a tools map.
  push({ name: "message_agent", group: "a2a", schema: hermesMessageAgentSchema(), handler: messageAgent, registered: false, inCoreToolset: false })

  const seen = new Set<string>()
  return rows.map((row, index) => {
    if (seen.has(row.name)) throw new Error(`duplicate Hermes tool definition: ${row.name}`)
    seen.add(row.name)
    const injectedOnly = row.registered === false
    return {
      name: row.name,
      description: row.schema.description,
      parameters: row.schema.parameters,
      schema: row.schema,
      handler: row.handler,
      group: row.group,
      toolset: row.group,
      registered: !injectedOnly,
      injectedOnly,
      inCoreToolset: row.inCoreToolset ?? !injectedOnly,
      order: index,
      ...(row.selfCheckedArgs !== undefined ? { selfCheckedArgs: row.selfCheckedArgs } : {}),
      ...(row.compatArgs !== undefined ? { compatArgs: row.compatArgs } : {}),
      ...(row.writeKind !== undefined ? { writeKind: row.writeKind } : {}),
    }
  })
}

/** Funnel entry for one definition (schema unwraps to the parameters object). */
export function hermesToolEntryOf(definition: HermesToolDefinitionEntry): HermesToolEntry {
  return {
    name: definition.name,
    toolset: definition.toolset,
    schema: definition.parameters,
    handler: definition.handler,
    builtin: true,
    ...(definition.selfCheckedArgs !== undefined ? { selfCheckedArgs: definition.selfCheckedArgs } : {}),
    ...(definition.compatArgs !== undefined ? { compatArgs: definition.compatArgs } : {}),
    ...(definition.writeKind !== undefined ? { writeKind: definition.writeKind } : {}),
  }
}

export const HERMES_TOOL_DEFINITIONS: HermesToolDefinitionEntry[] = buildHermesToolDefinitions()

export const HERMES_TOOL_NAMES: readonly string[] = HERMES_TOOL_DEFINITIONS.map((d) => d.name)
export const HERMES_REGISTERED_TOOL_NAMES: readonly string[] = HERMES_TOOL_DEFINITIONS.filter((d) => d.registered).map((d) => d.name)
export const HERMES_INJECTED_ONLY_TOOL_NAMES: readonly string[] = HERMES_TOOL_DEFINITIONS.filter((d) => d.injectedOnly).map((d) => d.name)

export function parseHermesToolRegistryConfig(input: unknown): Record<string, unknown> {
  if (input !== null && typeof input === "object" && !Array.isArray(input)) {
    return input as Record<string, unknown>
  }
  return {}
}

export function createHermesToolRegistryFeature(deps: HermesToolRegistryDeps = {}): MicroFeature<Record<string, unknown>> {
  return defineFeature<Record<string, unknown>>({
    name: "hermes-tool-registry",
    apiVersion: 1,
    provides: ["hermes-tool-registry"],
    configSchema: { parse: parseHermesToolRegistryConfig },
    // No tool claims here: the per-group microliths claim their tools (the
    // census reads claims), and this registry is the central definition
    // object + funnel registration surface. message_agent is never claimed.
    init(ctx: FeatureContext<Record<string, unknown>>) {
      const definitions = buildHermesToolDefinitions(deps)
      const byName = new Map(definitions.map((d) => [d.name, d]))
      const service = {
        definitions,
        list: () => definitions,
        names: () => definitions.map((d) => d.name),
        registeredNames: () => definitions.filter((d) => d.registered).map((d) => d.name),
        injectedOnlyNames: () => definitions.filter((d) => d.injectedOnly).map((d) => d.name),
        get: (name: string) => byName.get(name),
        entryOf: (name: string): HermesToolEntry | undefined => {
          const found = byName.get(name)
          return found !== undefined && found.registered ? hermesToolEntryOf(found) : undefined
        },
        registerIntoDispatch: (dispatchRegistry: { register: (entry: HermesToolEntry) => unknown }): string[] => {
          const names: string[] = []
          for (const definition of definitions) {
            if (!definition.registered) continue
            dispatchRegistry.register(hermesToolEntryOf(definition))
            names.push(definition.name)
          }
          return names
        },
      }
      ctx.services.set("hermes-tool-registry", service)
      const dispatch = ctx.services.get("hermes-dispatch") as { registry?: { register: (entry: HermesToolEntry) => unknown } } | undefined
      if (dispatch?.registry !== undefined && typeof dispatch.registry.register === "function") {
        try {
          service.registerIntoDispatch(dispatch.registry)
        } catch (error) {
          ctx.log("hermes-tool-registry: dispatch registration failed", { error: error instanceof Error ? error.message : String(error) })
        }
      }
      ctx.log("hermes-tool-registry ready", { tools: definitions.filter((d) => d.registered).length })
      return {}
    },
  })
}
