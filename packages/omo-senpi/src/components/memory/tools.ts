import type { AgentToolResult, ToolDefinition } from "@code-yeongyu/senpi"
import {
  MemoryStaleReadError,
  MemoryToolError,
  MEMORY_AUTHORITY_RULE,
  type MemoryToolCommit,
  USER_QUOTE_RULE,
} from "@oh-my-opencode/memory-core"
import { Type, type Static, type TSchema } from "typebox"

import { prepareMemoryEngineSession } from "./engine-session"
import { createMemoryWriteRenderResult, renderMemoryWriteCall } from "./memory-write-render"

import type { SenpiExtensionAPI } from "../../extension/types"
import type { MemoryIdentityContext } from "./context"

import { MEMORY_CALL_TIMEOUT_MS, boundMemoryCall, type MemoryCallStage, type MemoryCallState } from "./tool-call-bound"
import { MEMORY_TOOL_DESCRIPTION, MEMORY_TOOL_NAME } from "./tool-metadata"
import { sessionIdFrom } from "./wiring-context"

export { MEMORY_TOOL_NAME }

const UNBOUND_IDENTITY_MESSAGE =
  "no memory identity bound to this session yet; the binding is re-established on the next user turn, or start a new session if this persists"

export const MemoryToolParams = Type.Object({
  command: Type.Union(
    [
      Type.Literal("create"),
      Type.Literal("str_replace"),
      Type.Literal("insert"),
      Type.Literal("delete"),
      Type.Literal("rename"),
      Type.Literal("update_description"),
      Type.Literal("apply_patch"),
      Type.Literal("read_projection"),
    ],
    { description: "The memory operation to perform." },
  ),
  reason: Type.String({ description: "Commit message for writes; for read_projection, copy the advertised reason." }),
  file_path: Type.Optional(
    Type.String({
      description:
        "For read_projection, the advertised opaque ID (not a path). For writes, a path relative to or inside the memory repo.",
    }),
  ),
  old_path: Type.Optional(Type.String({ description: "Current path of the memory file. Required by rename." })),
  new_path: Type.Optional(Type.String({ description: "Destination path of the memory file. Required by rename." })),
  old_string: Type.Optional(Type.String({ description: "Exact text to replace. Required by str_replace." })),
  new_string: Type.Optional(Type.String({ description: "Replacement text. Required by str_replace." })),
  insert_line: Type.Optional(
    Type.Number({ description: "1-based line number at which to insert text. Required by insert." }),
  ),
  insert_text: Type.Optional(Type.String({ description: "Text to insert. Required by insert." })),
  description: Type.Optional(
    Type.String({
      description: "Frontmatter description of the memory block. Required by create and update_description.",
    }),
  ),
  file_text: Type.Optional(Type.String({ description: "Initial body text for create." })),
  input: Type.Optional(Type.String({ description: "Codex-style patch text for apply_patch." })),
  source: Type.Optional(
    Type.Union([Type.Literal("user"), Type.Literal("agent"), Type.Literal("inferred")], {
      description:
        "Who the saved content came from: user (the user said it), agent (your own suggestion or statement), inferred (your conclusion). Omitted means inferred. Saved as the note's provenance receipt.",
    }),
  ),
  user_quote: Type.Optional(Type.String({ description: USER_QUOTE_RULE })),
})

/** One path touched by the commit, with the line counts `git show --numstat` reported for it. */
export interface MemoryWriteAffectedFile {
  readonly path: string
  readonly insertions: number
  readonly deletions: number
}

/**
 * RAW post-commit facts for the visible tool-result row. This is a decoration payload: it carries
 * numbers and identifiers only - no prose, no formatting, no tone - so the renderer owns every
 * presentation decision, and each field is optional because gathering it is best-effort.
 */
export interface MemoryWriteNotice {
  readonly sha: string
  readonly subject: string
  readonly identity: string
  readonly affected: readonly MemoryWriteAffectedFile[]
  readonly size?: {
    readonly systemBytes: number
    readonly totalBytes: number
    readonly fileCount: number
  }
  readonly timeline: {
    readonly entriesToday?: number
    readonly previousEntryAtISO?: string
    readonly lastConsolidationAtISO?: string
    readonly unreflectedSteps?: number
  }
}

export interface MemoryToolResultDetails {
  readonly message: string
  readonly errorCode?: "stale_read"
  /** Present only after a successful commit while the write-notice gate is on. */
  readonly writeNotice?: MemoryWriteNotice
}

// The agent loop honors an inline `isError` on the returned result (senpi builtin tool convention);
// the base AgentToolResult type does not declare it, so it is intersected on here.
export type MemoryToolExecutionResult = AgentToolResult<MemoryToolResultDetails> & { readonly isError?: boolean }

export type MemoryToolDefinition<TParams extends TSchema> = Omit<
  ToolDefinition<TParams, MemoryToolResultDetails>,
  "execute"
> & {
  readonly execute: (
    toolCallId: string,
    params: Static<TParams>,
    signal?: AbortSignal,
    onUpdate?: unknown,
    ctx?: unknown,
  ) => Promise<MemoryToolExecutionResult>
}

export interface MemoryToolWriteNoticeOptions {
  /** memory.write_notice.enabled; false gathers nothing and renders the plain message. */
  readonly enabled: boolean
  /** Bound session whose journal state supplies the unreflected-step count. */
  readonly resolveSessionId?: () => string | undefined
}

export interface MemoryToolsOptions {
  readonly readProjection?: (ref: string, eventCtx: unknown) => Promise<string | undefined>
  /** Writer-lock wait budget before contention is reported; defaults to 5000ms. */
  readonly lockWaitTimeoutMs?: number
  /** Writer-lock retry cadence while waiting; defaults to the memory-core default (25ms). */
  readonly lockRetryDelayMs?: number
  /** Whole-call budget before the call reports a timeout; defaults to MEMORY_CALL_TIMEOUT_MS. */
  readonly callTimeoutMs?: number
  /** Post-commit notice seam (plan IC-4): invoked once after each successful commit, never on errors. */
  readonly onCommit?: (commit: MemoryToolCommit) => void
  /** Visible tool-result notice; absent behaves as disabled. */
  readonly writeNotice?: MemoryToolWriteNoticeOptions
}

export type MemoryContextResolver = (sessionId?: string) => MemoryIdentityContext | undefined

export function createMemoryTools(
  resolveContext: MemoryContextResolver,
  options: MemoryToolsOptions = {},
): readonly [MemoryToolDefinition<typeof MemoryToolParams>] {
  return [createMemoryTool(resolveContext, options)]
}

// Registration is cheap and always available; ACTIVATION is gated at execute time through the
// resolver (the session_start binding seam), so a stale invocation in an unbound session returns
// an actionable initialization error instead of failing to find the tool.
export function registerMemoryTools(
  pi: SenpiExtensionAPI,
  resolveContext: MemoryContextResolver,
  options: MemoryToolsOptions = {},
): void {
  for (const tool of createMemoryTools(resolveContext, options)) pi.registerTool({ ...tool })
}

export function registerMemoryToolSurface(
  pi: SenpiExtensionAPI,
  resolveContext: MemoryContextResolver,
  options: MemoryToolsOptions = {},
): void {
  registerMemoryTools(pi, resolveContext, options)
}

function createMemoryTool(
  resolveContext: MemoryContextResolver,
  options: MemoryToolsOptions,
): MemoryToolDefinition<typeof MemoryToolParams> {
  return {
    name: MEMORY_TOOL_NAME,
    label: "Memory",
    description: MEMORY_TOOL_DESCRIPTION,
    promptSnippet:
      "memory - read advertised pinned projections or edit memory blocks; writes auto-commit",
    promptGuidelines: [
      "Record durable facts, preferences, and decisions with the memory tool as you learn them; every change is committed with the reason you provide.",
      "Pass source on every write. Record a user decision only as source user with one whole user message, verbatim, in user_quote; your own recommendations are source agent, never 'the user agreed'.",
      "Memory files are markdown with YAML frontmatter; keep each block's description accurate because the memory index surfaces it.",
      "When creating, renaming, or deleting memory files, update [[path]] references in other memory files so they stay discoverable.",
    ],
    parameters: MemoryToolParams,
    executionMode: "sequential",
    renderShell: "self",
    execute: async (_toolCallId, params, signal, _onUpdate, ctx) => {
      if (params.command === "read_projection") {
        const ref = params.file_path
        const body = ref && /^[a-f0-9]{64}$/.test(ref) ? await options.readProjection?.(ref, ctx) : undefined
        return body === undefined
          ? errorResult("No such pinned memory projection for this session.")
          : okResult(`${MEMORY_AUTHORITY_RULE}\n\n${body}`)
      }
      const writeParams = { ...params, command: params.command }
      const context = resolveContext(sessionIdFrom(ctx))
      if (context === undefined) return errorResult(`${MEMORY_TOOL_NAME}: ${UNBOUND_IDENTITY_MESSAGE}`)
      // The versions this session read, snapshotted at call time: a write against a block that changed since is refused (#13278).
      const expectedVersions = context.observedVersions && new Map(context.observedVersions)
      const observedAliases = context.observedAliases?.size ? new Map(context.observedAliases) : undefined
      let stage: MemoryCallStage = "prepare"
      const runWrite = async (call: MemoryCallState): Promise<MemoryToolExecutionResult> => {
        const { runMemoryWrite } = await import("#omo-memory-memfs-runtime")
        // Keep preparation in the entry so it shares the repository creation latch with device sync.
        const { repo, lock, author } = await prepareMemoryEngineSession(context.identity, context.identityPaths, options)
        const write = await runMemoryWrite({
          repoDir: repo.dir,
          lock,
          ...(expectedVersions === undefined ? {} : { expectedVersions }),
          ...(observedAliases === undefined ? {} : { observedAliases }),
          params: { ...writeParams, author },
          provenanceInput: params,
          onStage: (next) => {
            stage = next
          },
        })
        if (write.kind === "failed") return errorResult(write.message, write.errorCode)
        const result = write.result
        stage = "report"
        // A write that lands after its call was answered as cancelled or timed out must not announce itself as an edit.
        if (call.stopped) return okResult(result.message)
        if (result.commit !== undefined) options.onCommit?.(result.commit)
        if (call.stopped) return okResult(result.message)
        return okResult(result.message, await writeNoticeFor(context, result.commit, options))
      }
      const outcome = await boundMemoryCall(runWrite, {
        command: params.command,
        stage: () => stage,
        timeoutMs: options.callTimeoutMs ?? MEMORY_CALL_TIMEOUT_MS,
        ...(signal === undefined ? {} : { signal }),
      })
      if (outcome.kind === "stopped") return errorResult(outcome.message)
      if (outcome.kind === "failed") {
        if (outcome.error instanceof MemoryStaleReadError) return errorResult(outcome.error.message, "stale_read")
        if (outcome.error instanceof MemoryToolError) return errorResult(outcome.error.message)
        throw outcome.error
      }
      return outcome.value
    },
    renderCall: renderMemoryWriteCall,
    renderResult: renderResultFor(options),
  }
}

function renderResultFor(options: MemoryToolsOptions) {
  return createMemoryWriteRenderResult({ enabled: () => options.writeNotice?.enabled === true })
}

/**
 * Gathering is DECORATION for the visible row: it runs only behind the gate, only after a real
 * commit, and it can never fail the tool result, so the whole call is wrapped once more here on
 * top of the per-field guards inside `gatherMemoryWriteNotice`.
 */
async function writeNoticeFor(
  context: MemoryIdentityContext,
  commit: MemoryToolCommit | undefined,
  options: MemoryToolsOptions,
): Promise<MemoryWriteNotice | undefined> {
  if (commit === undefined || options.writeNotice?.enabled !== true) return undefined
  try {
    const sessionId = options.writeNotice.resolveSessionId?.()
    // Bounded: a wedged git or filesystem probe degrades the row, it never holds the tool result.
    return await Promise.race([
      (async () => {
        const { gatherMemoryWriteNotice } = await import("#omo-memory-memfs-runtime")
        return gatherMemoryWriteNotice(context, commit, sessionId === undefined ? {} : { sessionId })
      })(),
      new Promise<undefined>((resolve) => {
        setTimeout(resolve, WRITE_NOTICE_BUDGET_MS).unref?.()
      }),
    ])
  } catch {
    return undefined
  }
}

/** Whole-gather budget; the row is decoration, so it yields to the result long before git does. */
const WRITE_NOTICE_BUDGET_MS = 3_000

function okResult(message: string, writeNotice?: MemoryWriteNotice): MemoryToolExecutionResult {
  return {
    content: [{ type: "text", text: message }],
    details: { message, ...(writeNotice === undefined ? {} : { writeNotice }) },
  }
}

function errorResult(message: string, errorCode?: "stale_read"): MemoryToolExecutionResult {
  return {
    content: [{ type: "text", text: message }],
    details: { message, ...(errorCode === undefined ? {} : { errorCode }) },
    isError: true,
  }
}
