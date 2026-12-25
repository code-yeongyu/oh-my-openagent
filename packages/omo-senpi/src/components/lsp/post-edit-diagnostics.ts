import {
  extractMutatedFilePaths as extractSharedMutatedFilePaths,
  MUTATION_TOOL_NAMES,
} from "../post-mutation/post-mutation"
import {
  collectPostEditDiagnostics,
  createPostEditNotConfiguredCache,
  resetPostEditNotConfiguredCache,
  type PostEditDiagnosticsBlock,
  type PostEditDiagnosticsOutcome,
  type PostEditFileLocation,
  type PostEditNotConfiguredCache,
} from "@oh-my-opencode/lsp-core/post-edit"
import { createLateDiagnostics, type LateDiagnostics } from "./late-diagnostics.js"

export type DiagnosticsRunner = (filePath: string, recompute?: boolean) => Promise<PostEditDiagnosticsOutcome>

const POST_EDIT_DIAGNOSTICS_CONCURRENCY = 4
const POST_EDIT_DIAGNOSTICS_WIDGET_KEY = "omo-senpi-lsp"

type WidgetPlacement = "aboveEditor" | "belowEditor"
type WidgetSetter = (
  key: string,
  content: readonly string[] | undefined,
  options?: { placement?: WidgetPlacement },
) => void

export interface ToolResultLike {
  readonly toolCallId: string
  readonly toolName: string
  readonly input: Record<string, unknown>
  readonly content: readonly { readonly type: string; readonly text?: string }[]
  readonly isError: boolean
}

export interface PostEditDiagnosticsResult {
  content?: ToolResultLike["content"]
  widgetLines: readonly string[] | undefined
}

export interface LspPostEditSessionState {
  getOrCreate(sessionId: string | undefined): PostEditNotConfiguredCache
  /** Undefined without a session id: nothing could hand a late diagnostic back, so the edit waits for it. */
  lateDiagnostics(sessionId: string | undefined, cwd: string): LateDiagnostics | undefined
  reset(sessionId: string | undefined): void
  delete(sessionId: string | undefined): void
}

export function createLspPostEditSessionState(): LspPostEditSessionState {
  const caches = new Map<string, PostEditNotConfiguredCache>()
  const late = new Map<string, LateDiagnostics>()
  return {
    lateDiagnostics(sessionId, cwd) {
      if (sessionId === undefined) return undefined
      let diagnostics = late.get(sessionId)
      if (diagnostics === undefined) {
        diagnostics = createLateDiagnostics(cwd)
        late.set(sessionId, diagnostics)
      }
      return diagnostics
    },
    getOrCreate(sessionId: string | undefined): PostEditNotConfiguredCache {
      if (sessionId === undefined) return createPostEditNotConfiguredCache()
      let cache = caches.get(sessionId)
      if (cache === undefined) {
        cache = createPostEditNotConfiguredCache()
        caches.set(sessionId, cache)
      }
      return cache
    },
    reset(sessionId: string | undefined): void {
      if (sessionId === undefined) return
      resetPostEditNotConfiguredCache(this.getOrCreate(sessionId))
    },
    delete(sessionId: string | undefined): void {
      if (sessionId === undefined) return
      caches.delete(sessionId)
      late.get(sessionId)?.clear()
      late.delete(sessionId)
    },
  }
}

export function shouldRunPostEditDiagnostics(event: ToolResultLike): boolean {
  return !event.isError && MUTATION_TOOL_NAMES.has(event.toolName)
}

export function postEditDiagnosticsText({ filePath, diagnostics, blocking }: PostEditDiagnosticsBlock): string {
  return blocking
    ? `LSP errors detected in ${filePath}, please fix:\n${diagnostics}`
    : `LSP note for ${filePath} (the edit itself is not affected):\n${diagnostics}`
}

export async function appendPostEditDiagnostics(
  event: ToolResultLike,
  runDiagnostics: DiagnosticsRunner,
  cache?: PostEditNotConfiguredCache,
  locateFile?: (filePath: string) => PostEditFileLocation,
  late?: LateDiagnostics,
): Promise<PostEditDiagnosticsResult | undefined> {
  if (!shouldRunPostEditDiagnostics(event)) return undefined

  const filePaths = extractMutatedFilePaths(event)
  if (filePaths.length === 0) return undefined

  const run = (paths: readonly string[], recompute = false) =>
    collectPostEditDiagnostics({
      filePaths: paths,
      runDiagnostics: (filePath) => runDiagnostics(filePath, recompute),
      cache,
      maxConcurrency: POST_EDIT_DIAGNOSTICS_CONCURRENCY,
      ...(locateFile === undefined ? {} : { locateFile }),
    })
  const blocks = late === undefined ? (await run(filePaths)).blocks : await late.check(filePaths, run)

  if (blocks === undefined || blocks.length === 0) {
    return { widgetLines: undefined }
  }

  return {
    content: [
      ...event.content,
      ...blocks.map((block) => ({ type: "text" as const, text: `\n\n${postEditDiagnosticsText(block)}` })),
    ],
    widgetLines: undefined,
  }
}

export function syncPostEditDiagnosticsWidget(
  setWidget: WidgetSetter,
  result: PostEditDiagnosticsResult | undefined,
): void {
  if (!result) return
  setWidget(POST_EDIT_DIAGNOSTICS_WIDGET_KEY, result.widgetLines, { placement: "belowEditor" })
}

export const extractMutatedFilePaths = extractSharedMutatedFilePaths

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null
}
