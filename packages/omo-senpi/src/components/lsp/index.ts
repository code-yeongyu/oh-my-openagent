import { readdirSync, readFileSync } from "node:fs"
import { join } from "node:path"
import { loadSenpiOmoConfig } from "../config-resolution"
import { resolveAgentHome } from "../agent-home/resolve-agent-home"
import { resolveSessionAgentDir } from "../memory/session-context-resolver"
import { createFormatterStep } from "../formatter/formatter"
import { MUTATION_TOOL_NAMES } from "../post-mutation/post-mutation"
import { reinstallStep } from "../reinstall/reinstall-step"
import { createLazyValue, deferUntilAfterFirstPaint } from "../../extension/startup-deferral"
import type { ComponentContext, OmoSenpiComponent, SenpiExtensionAPI } from "../../extension/types"
import {
  lsp_diagnostics,
  lsp_find_references,
  lsp_goto_definition,
  lsp_prepare_rename,
  lsp_rename,
  lsp_symbols,
} from "./adapter/descriptors.js"
import { getConfigNotices } from "./adapter/migration-notices.js"
import { scopeLspDaemonToAgentDir } from "./daemon-scope.js"
import { callPackagedDaemonTool, clearPackagedDaemonToolClientCache } from "./daemon-tool-client.js"
import { isRecord, isToolResultLike, sessionIdFromContext } from "./event-context.js"
import type { DiagnosticsRunner, LspPostEditSessionState, ToolResultLike } from "./post-edit-diagnostics.js"
import type { DaemonToolCaller, PostEditRuntime } from "./post-edit-runtime.js"

const LSP_TOOLS_ENABLED_FLAG = "omo-senpi-lsp-tools-enabled"
const LSP_POST_EDIT_DIAGNOSTICS_ENABLED_FLAG = "omo-senpi-lsp-post-edit-diagnostics-enabled"

interface LspComponentOptions {
  readonly formatter?: ReturnType<typeof createFormatterStep>
  readonly postEdit?: {
    readonly runDiagnostics?: DiagnosticsRunner
    readonly state?: LspPostEditSessionState
  }
  readonly callDaemonTool?: DaemonToolCaller
}

export function createLspComponent(options: LspComponentOptions = {}): OmoSenpiComponent {
  return {
    name: "lsp",
    register(pi, ctx) {
      scopeLspDaemonToAgentDir()
      const cwd = pi.cwd ?? process.cwd()
      let postEdit: PostEditRuntime | undefined
      let loadingPostEdit: Promise<PostEditRuntime> | undefined
      const loadPostEdit = () => {
        loadingPostEdit ??= import("#omo-post-edit-runtime").then(
          (runtime) => {
            postEdit = runtime.createPostEditRuntime({
              cwd: () => pi.cwd ?? process.cwd(),
              agentDir: (eventCtx) => resolveSessionAgentDir(eventCtx) ?? resolveAgentHome({ env: process.env }),
              runDiagnostics:
                options.postEdit?.runDiagnostics ??
                runtime.createLspDiagnosticsRunner(cwd, options.callDaemonTool ?? callPackagedDaemonTool),
              state: options.postEdit?.state ?? runtime.createLspPostEditSessionState(),
              sendMessage: (message, sendOptions) => pi.sendMessage(message, sendOptions),
              warn: (message, details) => ctx.logger.warn(message, details),
            })
            return postEdit
          },
          (error: unknown) => {
            loadingPostEdit = undefined
            throw error
          },
        )
        return loadingPostEdit
      }
      // The formatter reads omo config and the project's formatter markers off disk, and nothing
      // before the first mutation tool result can observe it: built on first use, so a session
      // that never edits a file never pays for it.
      const formatMutation = createLazyValue(
        () =>
          options.formatter ??
          createFormatterStep({
            config: loadSenpiOmoConfig({ cwd }).config.formatOnMutation,
            markers: (markerCwd) => listProjectMarkers(markerCwd),
            readMarker: (markerCwd, marker) => readProjectMarker(markerCwd, marker),
            logger: ctx.logger,
          }),
      )
      registerLspFlags(pi)
      if (ctx.config.getFlag(LSP_TOOLS_ENABLED_FLAG) === false) return

      // A startup diagnostic, not a precondition: reading both .pi configs is fs work the first
      // paint should not wait for, and the warning still reaches the same logger one tick later.
      deferUntilAfterFirstPaint(ctx, "lsp project-config notices", () => {
        for (const notice of getConfigNotices()) {
          ctx.logger.warn(
            "omo-senpi ignored project-local LSP commands; move custom commands to the user .pi config",
            notice,
          )
        }
      })

      registerLspTools(pi, cwd)

      const diagnose = async (event: ToolResultLike, eventCtx: unknown) => {
        if (event.isError || !MUTATION_TOOL_NAMES.has(event.toolName)) return undefined
        const runtime = await loadPostEdit().catch((error: unknown) => {
          ctx.logger.warn(
            `omo-senpi could not check the edited file: the post-edit runtime (extensions/omo-post-edit.js) failed to load; ${reinstallStep()}, then start a new session.`,
            { error },
          )
        })
        return runtime?.toolResult(event, eventCtx)
      }
      pi.on("tool_result", async (event, eventCtx) => {
        const parsed = isToolResultLike(event) ? event : undefined
        if (!parsed) return undefined
        const formatted = await formatMutation.get()(parsed, pi.cwd ?? process.cwd(), sessionIdFromContext(eventCtx))
        const afterFormat = formatted.content
          ? { ...parsed, content: [...parsed.content, ...formatted.content] }
          : parsed
        if (formatted.error) return { content: afterFormat.content, isError: true }
        if (ctx.config.getFlag(LSP_POST_EDIT_DIAGNOSTICS_ENABLED_FLAG) === false)
          return formatted.content ? { content: afterFormat.content } : undefined
        const diagnosed = await diagnose(afterFormat, eventCtx)
        return diagnosed ?? (formatted.content ? { content: afterFormat.content } : undefined)
      })
      if (ctx.config.getFlag(LSP_POST_EDIT_DIAGNOSTICS_ENABLED_FLAG) !== false) {
        // None of these has anything to do before the first edit loaded the runtime.
        pi.on("session_compact", (_event, eventCtx) => postEdit?.sessionCompacted(eventCtx))
        pi.on("turn_end", (event, eventCtx) => postEdit?.turnEnd(event, eventCtx))
        pi.on("agent_start", (_event, eventCtx) => postEdit?.runStarted(eventCtx))
        pi.on("agent_settled", (_event, eventCtx) => postEdit?.runSettled(eventCtx))
      }

      pi.on("session_shutdown", (_event, eventCtx) => {
        postEdit?.sessionClosed(eventCtx)
        clearPackagedDaemonToolClientCache()
      })
    },
  }
}

function registerLspFlags(pi: SenpiExtensionAPI): void {
  pi.registerFlag(LSP_TOOLS_ENABLED_FLAG, {
    type: "boolean",
    default: true,
    description: "Enable omo-senpi LSP tools.",
  })
  pi.registerFlag(LSP_POST_EDIT_DIAGNOSTICS_ENABLED_FLAG, {
    type: "boolean",
    default: true,
    description: "Enable omo-senpi post-edit LSP diagnostics.",
  })
}

// Most sessions never call an LSP tool, so they ride in the tool-search catalog and activate on
// their first by-name call instead of costing every request their schemas (#11454).
const LSP_SEARCH_KEYWORDS: Readonly<Record<string, readonly string[]>> = {
  lsp_diagnostics: ["type errors", "typecheck", "compiler errors", "lint", "diagnostics"],
  lsp_goto_definition: ["go to definition", "where is it defined", "symbol definition"],
  lsp_find_references: ["find usages", "callers", "references", "blast radius"],
  lsp_symbols: ["outline", "document symbols", "workspace symbols", "symbol search"],
  lsp_prepare_rename: ["rename check", "can rename"],
  lsp_rename: ["rename symbol", "refactor rename"],
}

function registerLspTools(pi: SenpiExtensionAPI, cwd: string): void {
  for (const tool of [
    lsp_diagnostics,
    lsp_goto_definition,
    lsp_find_references,
    lsp_symbols,
    lsp_prepare_rename,
    lsp_rename,
  ]) {
    pi.registerTool({
      ...withPackagedDaemonRuntime(tool, cwd),
      exposure: "search",
      allowLazyActivation: true,
      searchGroup: "lsp",
      searchKeywords: LSP_SEARCH_KEYWORDS[tool.name] ?? [],
    })
  }
}

type LspTool = {
  readonly name: string
  execute(
    toolCallId: string,
    rawParams: unknown,
    signal?: AbortSignal,
    onUpdate?: unknown,
    ctx?: unknown,
  ): Promise<unknown>
}

function withPackagedDaemonRuntime<TTool extends LspTool>(tool: TTool, cwd: string): TTool {
  return {
    ...tool,
    async execute(
      toolCallId: string,
      rawParams: unknown,
      signal?: AbortSignal,
      onUpdate?: unknown,
      ctx?: unknown,
    ): Promise<unknown> {
      const args = isRecord(rawParams) ? rawParams : {}
      return callPackagedDaemonTool(tool.name, args, { cwd, ...(signal === undefined ? {} : { signal }) })
    },
  }
}

function listProjectMarkers(cwd: string): string[] {
  try {
    return readdirSync(cwd)
  } catch {
    return []
  }
}
function readProjectMarker(cwd: string, marker: string): string {
  try {
    return readFileSync(join(cwd, marker), "utf8")
  } catch {
    return ""
  }
}
