// Everything that runs only after a file was edited, bundled as extensions/omo-post-edit.js and imported through
// `#omo-post-edit-runtime` on a session's first edit (see index.ts), so other sessions never load it.

import {
  classifyPostEditFileLocation,
  type PostEditDiagnosticsBlock,
  type PostEditDiagnosticsOutcome,
} from "@oh-my-opencode/lsp-core/post-edit"
import { userHomeDir } from "@oh-my-opencode/utils/home-directory"
import { reportToolHookStatus } from "../../extension/tool-hook-status"
import type { callPackagedDaemonTool } from "./daemon-tool-client.js"
import { isRecord, isToolResultLike, sessionIdFromContext } from "./event-context.js"
import {
  appendPostEditDiagnostics,
  createLspPostEditSessionState,
  postEditDiagnosticsText,
  shouldRunPostEditDiagnostics,
  syncPostEditDiagnosticsWidget,
  type DiagnosticsRunner,
  type LspPostEditSessionState,
  type ToolResultLike,
} from "./post-edit-diagnostics.js"
import { postEditOutcomeFromDaemonResult } from "./post-edit-outcome.js"

export { createLspPostEditSessionState }

const LATE_DIAGNOSTICS_MESSAGE_TYPE = "omo-senpi-lsp-diagnostics"

export type DaemonToolCaller = typeof callPackagedDaemonTool

type WidgetPlacement = "aboveEditor" | "belowEditor"

interface WidgetContext {
  readonly ui?: {
    setWidget?(key: string, content: readonly string[] | undefined, options?: { placement?: WidgetPlacement }): void
  }
}

interface ToolResultHandlerResult {
  readonly content?: ToolResultLike["content"]
}

export interface PostEditHost {
  cwd(): string
  agentDir(eventCtx: unknown): string
  readonly runDiagnostics: DiagnosticsRunner
  readonly state: LspPostEditSessionState
  sendMessage(message: Record<string, unknown>, options: Record<string, unknown>): unknown
  warn(message: string, details: unknown): void
}

export function createPostEditRuntime(host: PostEditHost) {
  const lateDiagnostics = (eventCtx: unknown) => host.state.lateDiagnostics(sessionIdFromContext(eventCtx), host.cwd())
  return {
    toolResult: (event: unknown, eventCtx: unknown) =>
      handlePostEditDiagnosticsToolResult(
        event,
        eventCtx,
        host.runDiagnostics,
        host.state,
        host.cwd(),
        host.agentDir(eventCtx),
      ),
    async turnEnd(event: unknown, eventCtx: unknown) {
      if (!isRecord(event) || event["outcome"] !== "completed") return undefined
      const runEnds = Array.isArray(event["toolResults"]) && event["toolResults"].length === 0
      const signal = isRecord(eventCtx) && eventCtx["signal"] instanceof AbortSignal ? eventCtx["signal"] : undefined
      const taken = lateDiagnostics(eventCtx)?.take(runEnds, () => signal?.aborted === true)
      const blocks = taken === undefined ? [] : await unlessStopped(taken, signal)
      if (blocks.length === 0) return undefined
      const message = lateDiagnosticsMessage(blocks)
      notifyTerminal(eventCtx, message.content)
      const entries = Array.isArray(event["entries"]) ? event["entries"] : []
      return {
        entries: [...entries, { type: "custom_message", ...message }],
        continue: event["continue"] === true || (runEnds && blocks.some((block) => block.blocking)),
      }
    },
    runStarted(eventCtx: unknown): void {
      lateDiagnostics(eventCtx)?.runStarted()
    },
    // A message sent into a running turn is dropped when the person stops it, so only an idle session gets one.
    runSettled(eventCtx: unknown): void {
      lateDiagnostics(eventCtx)?.runSettled(
        (blocks) => host.sendMessage(lateDiagnosticsMessage(blocks), { triggerTurn: false }),
        (error) => host.warn("omo-senpi late LSP diagnostics were not delivered", { error }),
      )
    },
    sessionCompacted(eventCtx: unknown): void {
      host.state.reset(sessionIdFromContext(eventCtx))
    },
    sessionClosed(eventCtx: unknown): void {
      host.state.delete(sessionIdFromContext(eventCtx))
    },
  }
}

export type PostEditRuntime = ReturnType<typeof createPostEditRuntime>

/** A stop ends the wait at once. The checks it leaves stay in the store, so `runSettled` still delivers them. */
async function unlessStopped(
  taken: Promise<readonly PostEditDiagnosticsBlock[]>,
  signal: AbortSignal | undefined,
): Promise<readonly PostEditDiagnosticsBlock[]> {
  if (signal === undefined) return taken
  const { promise: stopped, resolve } = Promise.withResolvers<readonly PostEditDiagnosticsBlock[]>()
  const stop = () => resolve([])
  signal.addEventListener("abort", stop, { once: true })
  if (signal.aborted) stop()
  try {
    return await Promise.race([taken, stopped])
  } finally {
    signal.removeEventListener("abort", stop)
  }
}

/** Senpi announces an entry a handler returns only to RPC clients, so a terminal would show it after a reload only. */
function notifyTerminal(eventCtx: unknown, text: string): void {
  if (!isRecord(eventCtx) || eventCtx["mode"] !== "tui" || !isRecord(eventCtx["ui"])) return
  const notify = eventCtx["ui"]["notify"]
  if (typeof notify === "function") Reflect.apply(notify, eventCtx["ui"], [text, "warning"])
}

function lateDiagnosticsMessage(blocks: readonly PostEditDiagnosticsBlock[]) {
  return {
    customType: LATE_DIAGNOSTICS_MESSAGE_TYPE,
    content: blocks.map(postEditDiagnosticsText).join("\n\n"),
    display: true,
  }
}

export async function handlePostEditDiagnosticsToolResult(
  event: unknown,
  ctx: unknown,
  runDiagnostics: DiagnosticsRunner,
  state: LspPostEditSessionState = createLspPostEditSessionState(),
  cwd: string = process.cwd(),
  agentDir?: string,
): Promise<ToolResultHandlerResult | undefined> {
  if (!isToolResultLike(event)) return undefined
  if (shouldRunPostEditDiagnostics(event)) {
    reportToolHookStatus(ctx, "(OmO) Checking LSP Diagnostics")
  }
  const sessionId = sessionIdFromContext(ctx)
  const locateFile = (filePath: string) =>
    classifyPostEditFileLocation(filePath, {
      cwd,
      agentDirs: agentDir === undefined ? [] : [agentDir],
      homeDirs: [userHomeDir()],
    })
  const result = await appendPostEditDiagnostics(
    event,
    runDiagnostics,
    state.getOrCreate(sessionId),
    locateFile,
    state.lateDiagnostics(sessionId, cwd),
  )
  syncPostEditDiagnosticsWidget((key, content, options) => {
    if (isWidgetContext(ctx)) {
      ctx.ui?.setWidget?.(key, content, options)
    }
  }, result)
  return result?.content ? { content: result.content } : undefined
}

export function createLspDiagnosticsRunner(cwd: string, callDaemonTool: DaemonToolCaller): DiagnosticsRunner {
  return async (filePath: string, recompute = false): Promise<PostEditDiagnosticsOutcome> => {
    const args = { filePath, severity: "error", ...(recompute ? { recompute } : {}) }
    const result = await callDaemonTool("lsp_diagnostics", args, { cwd })
    return postEditOutcomeFromDaemonResult(result)
  }
}

function isWidgetContext(value: unknown): value is WidgetContext {
  return isRecord(value) && (value["ui"] === undefined || isRecord(value["ui"]))
}
