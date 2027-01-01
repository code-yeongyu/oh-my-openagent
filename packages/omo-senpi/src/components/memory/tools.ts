import type { AgentToolResult, ToolDefinition } from "@code-yeongyu/senpi"
import {
  MemoryToolError,
  MemoryStaleReadError,
  createNodeGitExec,
  parseClaimReceipt,
  runMemoryTool,
  type AdmissionOutcome,
  type MemoryToolCommit,
  type MemoryToolProvenance,
  USER_QUOTE_RULE,
} from "@oh-my-opencode/memory-core"
import { Type, type Static, type TSchema } from "typebox"

import type { FactsAgreementsSettings } from "./facts-agreements"
import type { RuleWriteResult } from "./memory-rule"
import { prepareMemoryEngineSession } from "./engine-session"
import { createMemoryWriteRenderResult, renderMemoryWriteCall } from "./memory-write-render"
import type { MemoryRpcSnapshot } from "./memory-rpc-bridge"
import { buildMemorySnapshot, createMemoryRpcGitRepo } from "./memory-rpc-snapshot-state"

import type { SenpiExtensionAPI } from "../../extension/types"
import type { MemoryIdentityContext } from "./context"

import { MEMORY_CALL_TIMEOUT_MS, boundMemoryCall, type MemoryCallStage, type MemoryCallState } from "./tool-call-bound"
import { MEMORY_TOOL_DESCRIPTION, MEMORY_TOOL_NAME } from "./tool-metadata"
import { sessionIdFrom } from "./wiring-context"

export { MEMORY_TOOL_NAME }

const UNBOUND_IDENTITY_MESSAGE =
  "no memory identity bound to this session yet; the binding is re-established on the next user turn, or start a new session if this persists"

const optionalText = (description: string) => Type.Optional(Type.String({ description }))

export const MemoryToolParams = Type.Object({
  command: Type.Union(
    [
      Type.Literal("rule"),
      Type.Literal("create"),
      Type.Literal("str_replace"),
      Type.Literal("insert"),
      Type.Literal("delete"),
      Type.Literal("rename"),
      Type.Literal("update_description"),
      Type.Literal("apply_patch"),
    ],
    { description: "The memory operation to perform." },
  ),
  text: optionalText("Rule to remember."),
  quote: optionalText("Exact excerpt from the person's message."),
  about: optionalText("What the rule applies to."),
  except: Type.Optional(Type.Array(Type.String(), { maxItems: 3 })),
  until: optionalText("ISO end date or instant, or task for a task-only answer."),
  question: optionalText("Held question ID being answered. Supply the answer in quote."),
  decline: Type.Optional(Type.Boolean({ description: "Only for an explicit no to that question." })),
  replaces: optionalText("Rule ID being changed."),
  reason: optionalText("Commit message required for file edits."),
  file_path: optionalText(
    "Target memory file: relative to the memory repo, or absolute inside it. Required by create, str_replace, insert, delete, and update_description.",
  ),
  old_path: optionalText("Current path of the memory file. Required by rename."),
  new_path: optionalText("Destination path of the memory file. Required by rename."),
  old_string: optionalText("Exact text to replace. Required by str_replace."),
  new_string: optionalText("Replacement text. Required by str_replace."),
  insert_line: Type.Optional(
    Type.Number({ description: "1-based line number at which to insert text. Required by insert." }),
  ),
  insert_text: optionalText("Text to insert. Required by insert."),
  description: optionalText("Frontmatter description of the memory block. Required by create and update_description."),
  file_text: optionalText("Initial body text for create."),
  input: optionalText("Codex-style patch text for apply_patch."),
  source: Type.Optional(
    Type.Union([Type.Literal("user"), Type.Literal("agent"), Type.Literal("inferred")], {
      description:
        "File provenance only. Use user for their words, agent for your statements, or inferred for your conclusions (default).",
    }),
  ),
  user_quote: optionalText(USER_QUOTE_RULE),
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
  readonly outcome?: AdmissionOutcome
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
  readonly now?: () => number
  readonly resolveAgreements?: (identity: string) => FactsAgreementsSettings
  readonly userTurns?: (sessionId: string) => number | undefined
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
    promptSnippet: "memory - save standing rules with rule and facts with file edits",
    promptGuidelines: [
      "Use rule for standing instructions. For file edits supply source: user decision -> source user + whole user message verbatim in user_quote; own recommendation -> source agent, never 'the user agreed'.",
      "Keep each block's description accurate (the memory index shows it). Create/rename/delete -> update [[path]] refs in other memory files.",
    ],
    parameters: MemoryToolParams,
    executionMode: "sequential",
    renderShell: "self",
    execute: async (_toolCallId, params, signal, _onUpdate, ctx) => {
      const sessionId = sessionIdFrom(ctx)
      const context = resolveContext(sessionId)
      if (context === undefined) return errorResult(`${MEMORY_TOOL_NAME}: ${UNBOUND_IDENTITY_MESSAGE}`)
      // The versions this session read, snapshotted at call time: a write against a block that changed since is refused (#13278).
      const expectedVersions = context.observedVersions && new Map(context.observedVersions)
      const observedAliases = context.observedAliases?.size ? new Map(context.observedAliases) : undefined
      let stage: MemoryCallStage = "prepare"
      const write = async (): Promise<RuleWriteResult> => {
        if (params.command === "rule") {
          const { rememberRule } = await import("#omo-memory-commands-runtime")
          return rememberRule(
            params,
            ctx,
            sessionId,
            options.resolveAgreements?.(context.identity),
            options.now ?? Date.now,
            async () => {
              const engine = await prepareEngine(context, options)
              stage = "lock"
              return {
                ...engine,
                userTurns: sessionId ? options.userTurns?.(sessionId) : undefined,
              }
            },
          )
        }
        const { repo, lock, author } = await prepareEngine(context, options)
        const provenance = readToolProvenance(params)
        return runMemoryTool({
          repo,
          lock,
          ...(expectedVersions === undefined ? {} : { expectedVersions }),
          ...(observedAliases === undefined ? {} : { observedAliases }),
          params: {
            ...params,
            command: params.command,
            reason: params.reason ?? "",
            author,
            ...(provenance === undefined ? {} : { provenance }),
          },
          onStage: (next) => {
            stage = next
          },
        })
      }
      const runWrite = async (call: MemoryCallState): Promise<MemoryToolExecutionResult> => {
        const result = await write()
        stage = "report"
        if (result.isError) return errorResult(result.message)
        // A write that lands after its call was answered as cancelled or timed out must not announce itself as an edit.
        if (call.stopped) return okResult(result.message)
        if (result.commit !== undefined) options.onCommit?.(result.commit)
        if (call.stopped) return okResult(result.message)
        return okResult(result.message, await writeNoticeFor(context, result.commit, options), result.outcome)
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
        if (outcome.error instanceof Error && outcome.error.name === "LockContentionError")
          return errorResult(outcome.error.message)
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
      gatherMemoryWriteNotice(context, commit, sessionId === undefined ? {} : { sessionId }),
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

export interface MemoryWriteNoticeDeps {
  /** Bound session id; without one the journal-derived unreflected-step count is unavailable. */
  readonly sessionId?: string
  /** Snapshot seam; production reuses the RPC snapshot builder so the numbers cannot drift. */
  readonly buildSnapshot?: (context: MemoryIdentityContext, sessionId: string) => Promise<MemoryRpcSnapshot>
}

/**
 * Collects the raw post-commit facts behind the visible notice. Every source is probed
 * independently and every probe swallows its own failure: a broken git, a missing reflection
 * directory, or a corrupt journal state omits ONLY its own field.
 */
export async function gatherMemoryWriteNotice(
  context: MemoryIdentityContext,
  commit: MemoryToolCommit,
  deps: MemoryWriteNoticeDeps = {},
): Promise<MemoryWriteNotice> {
  const [affected, snapshot] = await Promise.all([
    readAffectedFiles(context.identityPaths.repo, commit.sha),
    readSnapshot(context, deps),
  ])
  const repo = snapshot?.repo
  const size =
    repo === undefined ||
    repo.systemBytes === undefined ||
    repo.totalBytes === undefined ||
    repo.fileCount === undefined
      ? undefined
      : { systemBytes: repo.systemBytes, totalBytes: repo.totalBytes, fileCount: repo.fileCount }
  const unreflectedSteps = snapshot?.reflection.backlogSteps
  return {
    sha: commit.sha,
    subject: commit.subject,
    identity: context.identity,
    affected,
    ...(size === undefined ? {} : { size }),
    timeline: {
      ...(repo?.entriesToday === undefined ? {} : { entriesToday: repo.entriesToday }),
      ...(repo?.previousEntryAtISO === undefined ? {} : { previousEntryAtISO: repo.previousEntryAtISO }),
      ...(snapshot?.reflection.lastConsolidationAtISO === undefined
        ? {}
        : { lastConsolidationAtISO: snapshot.reflection.lastConsolidationAtISO }),
      ...(unreflectedSteps === undefined || unreflectedSteps <= 0 ? {} : { unreflectedSteps }),
    },
  }
}

async function readSnapshot(
  context: MemoryIdentityContext,
  deps: MemoryWriteNoticeDeps,
): Promise<MemoryRpcSnapshot | undefined> {
  const sessionId = deps.sessionId
  if (sessionId === undefined || sessionId.length === 0) return undefined
  try {
    if (deps.buildSnapshot !== undefined) return await deps.buildSnapshot(context, sessionId)
    return await buildMemorySnapshot(context, sessionId, {
      repo: createMemoryRpcGitRepo(context.identityPaths.repo),
      activeRun: () => undefined,
      tokenEstimates: new Map(),
      treeStats: new Map(),
    })
  } catch {
    return undefined
  }
}

/**
 * Per-path line counts from `git show --numstat -z <sha>`. The NUL-delimited form is used because
 * memory paths may contain characters git would otherwise quote; binary files report "-" counts
 * and are reported as zero rather than dropped.
 */
async function readAffectedFiles(repoPath: string, sha: string): Promise<readonly MemoryWriteAffectedFile[]> {
  try {
    const result = await createNodeGitExec().run(["show", "--numstat", "-z", "--format=", sha], {
      cwd: repoPath,
      timeoutMs: NUMSTAT_TIMEOUT_MS,
    })
    if (result.code !== 0) return []
    return parseNumstat(result.stdout)
  } catch {
    return []
  }
}

const NUMSTAT_TIMEOUT_MS = 10_000

/**
 * `--numstat -z` emits `<ins>\t<del>\t<path>\0` per file, except for renames, which emit
 * `<ins>\t<del>\t\0<old>\0<new>\0` - the destination path is what the notice reports.
 */
export function parseNumstat(stdout: string): readonly MemoryWriteAffectedFile[] {
  const fields = stdout.split("\0")
  const affected: MemoryWriteAffectedFile[] = []
  for (let index = 0; index < fields.length; index += 1) {
    const field = fields[index]
    if (field === undefined || field.trim().length === 0) continue
    const parts = field.split("\t")
    if (parts.length < 3) continue
    const insertions = countOf(parts[0])
    const deletions = countOf(parts[1])
    let path = parts[2] ?? ""
    if (path.length === 0) {
      // Rename: the old path and the new path follow as their own NUL-terminated fields.
      path = fields[index + 2] ?? fields[index + 1] ?? ""
      index += 2
    }
    if (path.length === 0) continue
    affected.push({ path, insertions, deletions })
  }
  return affected
}

function countOf(value: string | undefined): number {
  const parsed = Number.parseInt(value ?? "", 10)
  return Number.isSafeInteger(parsed) && parsed >= 0 ? parsed : 0
}

async function prepareEngine(context: MemoryIdentityContext, options: MemoryToolsOptions) {
  return prepareMemoryEngineSession(context.identity, context.identityPaths, {
    ...options,
    transient: context.identityPaths.root !== context.durableRoot,
  })
}

function readToolProvenance(value: unknown): MemoryToolProvenance | undefined {
  if (!isRecord(value) || !isRecord(value.provenance)) return undefined
  const provenance = value.provenance
  if (
    typeof provenance.sessionId !== "string" ||
    provenance.sessionId.length === 0 ||
    typeof provenance.userTurns !== "number" ||
    !Number.isSafeInteger(provenance.userTurns) ||
    provenance.userTurns < 0
  )
    return undefined
  const claim = parseClaimReceipt(provenance.claim)
  return { sessionId: provenance.sessionId, userTurns: provenance.userTurns, ...(claim === undefined ? {} : { claim }) }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value)
}

function okResult(
  message: string,
  writeNotice?: MemoryWriteNotice,
  outcome?: AdmissionOutcome,
): MemoryToolExecutionResult {
  return {
    content: [{ type: "text", text: message }],
    details: { message, ...(outcome && { outcome }), ...(writeNotice === undefined ? {} : { writeNotice }) },
  }
}

function errorResult(message: string, errorCode?: "stale_read"): MemoryToolExecutionResult {
  return {
    content: [{ type: "text", text: message }],
    details: { message, ...(errorCode === undefined ? {} : { errorCode }) },
    isError: true,
  }
}
