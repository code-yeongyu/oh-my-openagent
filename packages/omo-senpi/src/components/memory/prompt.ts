import type { BeforeAgentStartEventResult } from "@code-yeongyu/senpi"
import { join } from "node:path"
import {
  GitMemoryRepo,
  MemoryBlockCache,
  markMemoryBlock,
  replaceMemoryBlock,
  stripMemoryBlock,
  type AgreementItem,
  type CompileMemoryBlockOptions,
} from "@oh-my-opencode/memory-core"
import { existsSync } from "@oh-my-opencode/memory-core/fs"

import type { MemoryIdentityContext } from "./context"
import { newlyExpired } from "./projection-expiry"
import type { MemoryProjectionLimits } from "./projection-limits"
import {
  createProjectionPins,
  readPinRecord,
  type ProjectionPinRecord,
  type ProjectionPins,
  type ProjectionRepinReason,
  type ProjectionTurn,
} from "./projection-pin"
import { renderMemoryNotice } from "./prompt-notice"
import { estimateSystemTokensCached, MEMORY_PRESSURE_SOFT_RATIO } from "./status"
import { readUi } from "./wiring-context"

export {
  MEMORY_AGREEMENT_METADATA_TOKEN,
  MEMORY_NUDGE_METADATA_TOKEN,
  MEMORY_SOUL_METADATA_TOKEN,
} from "./prompt-notice"
export const MEMORY_PROMPT_TEMPLATE = "omo-senpi:before_agent_start:v3"
export const MEMORY_NOTICE_CUSTOM_TYPE = "omo-memory:notice"
export const MEMORY_PRESSURE_METADATA_TOKEN = "memory pressure:"

export interface MemoryPromptSession {
  readonly id: string
  /** Messages the branch's latest compaction pushed out of the live context; 0 while nothing compacted. */
  readonly compactedMessageCount: number
  readonly branch: readonly unknown[]
}

export interface MemoryPromptInjectionOptions {
  readonly resolveContext: (sessionId: string) => MemoryIdentityContext | undefined
  readonly createRepo?: (context: MemoryIdentityContext) => GitMemoryRepo
  readonly cache?: MemoryBlockCache
  readonly pins?: ProjectionPins
  /** Persists a pin as a session entry so a resumed or restarted session reproduces the same bytes. */
  readonly recordPin?: (record: ProjectionPinRecord) => void
  readonly onRepin?: (sessionId: string, reason: Exclude<ProjectionRepinReason, "first-turn">) => void
  readonly resolveCompileWarnTokens?: (identity: string) => number
  readonly resolveProjectionLimits?: (identity: string) => MemoryProjectionLimits
  readonly resolveNudgeTurns?: (repo: GitMemoryRepo, sessionId: string, identity: string) => Promise<number | undefined>
  readonly resolveSoulNotice?: (
    repo: GitMemoryRepo,
    sessionId: string,
    identity: string,
  ) => Promise<{ readonly sha: string } | undefined>
  readonly resolveAgreementsNotice?: (
    repo: GitMemoryRepo,
    sessionId: string,
    identity: string,
  ) => Promise<readonly AgreementItem[] | undefined>
  /**
   * A notice input (the nudge count or the soul notice) failed or timed out. The turn goes on without
   * that notice; the failure is reported here, never thrown into the extension (#9667).
   */
  readonly onNoticeInputFailed?: (input: "nudge" | "soul" | "agreements", sessionId: string, error: unknown) => void
}

/**
 * Per-run memory injection. The stable projection composes with the event's systemPrompt (never
 * rebuilds it), while session-volatile recall and maintenance notices return as a late hidden
 * custom message. Unbound/disabled sessions return undefined so the handler chain passes through.
 */
export interface MemoryPromptHandler {
  (payload: unknown, eventCtx?: unknown): Promise<BeforeAgentStartEventResult | undefined>
  /**
   * Compiles the block (and its pressure estimate) a new session's first prompt will need, at HEAD, so the prompt
   * finds it ready: in this process, or persisted for the next. The prompt shares the in-flight compile instead of
   * starting its own, so a prompt that arrives first is never slower than without the prebuild.
   */
  prebuild(context: MemoryIdentityContext): Promise<void>
  readProjection(ref: string, eventCtx: unknown): Promise<string | undefined>
}

export function createMemoryPromptHandler(options: MemoryPromptInjectionOptions): MemoryPromptHandler {
  const cache = options.cache ?? new MemoryBlockCache()
  const pins = options.pins ?? createProjectionPins()
  const recordPin = options.recordPin ?? (() => undefined)
  const createRepo = options.createRepo ?? defaultCreateRepo
  const repositoryNoticeSessions = new Set<string>()
  // The pressure estimate is a pure function of the commit, like the compiled block above it. Without
  // this memo every prompt listed the tree and read every system blob again (one git process each):
  // 45 git spawns between Enter and the provider request in a 2.7k-commit identity.
  const pressureEstimates = new Map<string, number>()
  const pressureInFlight = new Map<string, Promise<number>>()
  // Persisted with the compiled block: a relaunch reads the estimate of a commit instead of listing its tree again.
  // One estimate per revision is in flight at a time, so a prompt and a prebuild share it.
  const estimatePressure = (repo: GitMemoryRepo, revision: string): Promise<number> => {
    const known = pressureEstimates.get(revision)
    if (known !== undefined) return Promise.resolve(known)
    let pending = pressureInFlight.get(revision)
    if (pending === undefined) {
      // estimateSystemTokens throws on a failed read, so a stored estimate is always the commit's own.
      pending = cache
        .remember(repo, "system-token-estimate", revision, async () => ({
          value: String(await estimateSystemTokensCached(repo, revision, pressureEstimates)),
          persist: true,
        }))
        .then((stored) => {
          const tokens = Number(stored)
          pressureEstimates.set(revision, tokens)
          return tokens
        })
      pressureInFlight.set(revision, pending)
      void pending.finally(() => pressureInFlight.delete(revision)).catch(() => undefined)
    }
    return pending
  }
  async function noticeInput<T>(
    input: "nudge" | "soul" | "agreements",
    sessionId: string,
    read: () => Promise<T | undefined> | undefined,
  ): Promise<T | undefined> {
    try {
      return await read()
    } catch (error) {
      options.onNoticeInputFailed?.(input, sessionId, error)
      return undefined
    }
  }
  const blockOptions = (context: MemoryIdentityContext, readerAvailable: boolean): CompileMemoryBlockOptions => {
    const limits = options.resolveProjectionLimits?.(context.identity)
    if (limits === undefined) return { agentId: context.identity }
    const { optionalSystemMaxBytes, ...projection } = limits
    return {
      agentId: context.identity,
      projection,
      ...(readerAvailable && options.recordPin && optionalSystemMaxBytes ? { optionalSystemMaxBytes } : {}),
    }
  }
  async function project(
    repo: GitMemoryRepo,
    session: MemoryPromptSession,
    context: MemoryIdentityContext,
    preview: boolean,
    readerAvailable: boolean,
    eventCtx: unknown,
  ) {
    const head = await repo.head()
    // A not-yet-initialized identity is normal; a Git repository without HEAD is not.
    if (head === null && existsSync(join(repo.dir, ".git"))) return undefined
    const pinInput = { repo, sessionId: session.id, branch: session.branch, head }
    const limits = blockOptions(context, readerAvailable)
    let canFold = !!limits.optionalSystemMaxBytes
    const record = (pin: ProjectionPinRecord) => {
      try {
        recordPin(pin)
      } catch (error) {
        // Withdrawing an earlier advertisement is bookkeeping, not a repository read failure.
        if (!limits.optionalSystemMaxBytes && !readPinRecord(session.branch, session.id)?.advertised) throw error
        canFold = false
      }
    }
    const turn = preview ? await previewTurn(pins, pinInput) : await pins.advance({ ...pinInput, record })
    const compile = (fold: boolean) =>
      cache.compileWithExpiries(
        repo,
        `${MEMORY_PROMPT_TEMPLATE}:${context.identity}`,
        fold ? limits : { ...limits, optionalSystemMaxBytes: 0 },
        turn.revision,
        turn.asOfMs,
      )
    let compiled = await compile(canFold)
    if (!preview) {
      const refs = compiled.optionalRefs
      pins.advertise(
        { sessionId: session.id, branch: session.branch, record },
        refs?.length ? { identity: context.identity, repoPathHash: context.binding.repoPathHash, refs } : undefined,
      )
      // A locator is useful only if the branch can carry it across a restart.
      if (refs?.length) {
        const current = canFold ? await readPromptSession(eventCtx) : undefined
        const pin = current?.id === session.id ? readPinRecord(current.branch, session.id) : undefined
        if (
          pin?.revision !== turn.revision || pin?.pinnedAtMs !== turn.asOfMs ||
          pin.advertised?.identity !== context.identity ||
          pin.advertised.repoPathHash !== context.binding.repoPathHash ||
          JSON.stringify(pin.advertised.refs) !== JSON.stringify(refs)
        ) compiled = await compile(false)
      }
    }
    const { block, expiries } = compiled
    const pressureBlock = await addMemoryPressureMetadata(
      block,
      turn.revision,
      options.resolveCompileWarnTokens?.(context.identity),
      (revision) => estimatePressure(repo, revision),
    )
    return { turn, expiries, pressureBlock, record }
  }
  const handler = async (payload: unknown, eventCtx?: unknown): Promise<BeforeAgentStartEventResult | undefined> => {
    const preview = isRecord(payload) && payload.preview === true
    const systemPrompt = readSystemPrompt(payload)
    if (systemPrompt === undefined) return undefined
    const session = await readPromptSession(eventCtx)
    if (session === undefined) return undefined
    const context = options.resolveContext(session.id)
    if (context === undefined) return undefined

    // The projection and notice inputs share one HEAD read. A commit that lands during the
    // prompt is seen by the next prompt instead of half-seen by this one.
    const repo = withHeadReadOnce(createRepo(context))
    const ui = !preview && !repositoryNoticeSessions.has(session.id) ? readUi(eventCtx) : undefined
    // Like the nudge reads (#9667), projection failures must not cross the extension boundary.
    const projection = await project(repo, session, context, preview, hasSelectedMemory(payload), eventCtx).catch(() => undefined)
    if (projection === undefined) {
      if (ui !== undefined && !repositoryNoticeSessions.has(session.id)) {
        repositoryNoticeSessions.add(session.id)
        ui.notify(
          `Memory is unavailable: the repository at ${repo.dir} could not be read. Run /memory doctor for repair guidance.`,
          "warning",
        )
      }
      return { systemPrompt: stripMemoryBlock(systemPrompt) }
    }
    const { turn, expiries, pressureBlock } = projection
    // A preview (senpi's prompt-cache prewarm) keeps only the systemPrompt: compose at the revision the
    // real turn will use, and record no pin, consume no watermark, announce no repin. The notice inputs
    // only feed the message a preview discards, so their reads (a git log each) are skipped too.
    const nudgeTurns = preview
      ? undefined
      : await noticeInput("nudge", session.id, () => options.resolveNudgeTurns?.(repo, session.id, context.identity))
    const soulNotice = preview
      ? undefined
      : await noticeInput("soul", session.id, () => options.resolveSoulNotice?.(repo, session.id, context.identity))
    const flaggedAgreements = preview
      ? undefined
      : await noticeInput("agreements", session.id, () =>
          options.resolveAgreementsNotice?.(repo, session.id, context.identity),
        )
    if (turn.repinned !== undefined && turn.repinned !== "first-turn") options.onRepin?.(session.id, turn.repinned)
    const expired = preview
      ? []
      : newlyExpired(expiries, {
          pinnedAtMs: turn.asOfMs,
          noticedThroughMs: turn.expiryNoticedThroughMs,
          nowMs: turn.nowMs,
        })
    if (expired.length > 0) pins.noticeExpiries({ sessionId: session.id, throughMs: turn.nowMs, record: projection.record })
    const notice = renderMemoryNotice({
      compactedMessageCount: session.compactedMessageCount,
      nudgeTurns,
      soulNotice,
      turn,
      expired,
      flaggedAgreements: flaggedAgreements ?? [],
    })
    const nextPrompt = replaceMemoryBlock(systemPrompt, markMemoryBlock(context.identity, pressureBlock))
    if (notice === undefined) return { systemPrompt: nextPrompt }
    return {
      systemPrompt: nextPrompt,
      message: {
        customType: MEMORY_NOTICE_CUSTOM_TYPE,
        content: notice,
        display: false,
      },
    }
  }
  return Object.assign(handler, {
    async readProjection(ref: string, eventCtx: unknown): Promise<string | undefined> {
      const session = await readPromptSession(eventCtx)
      if (!session) return undefined
      const context = options.resolveContext(session.id)
      const pin = readPinRecord(session.branch, session.id)
      if (
        !context || !blockOptions(context, true).optionalSystemMaxBytes ||
        !pin?.revision || !pin.advertised || pin.advertised.identity !== context.identity ||
        pin.advertised.repoPathHash !== context.binding.repoPathHash || !pin.advertised.refs.includes(ref)
      ) return undefined
      const { readOptionalProjection } = await import("#omo-memory-memfs-runtime")
      const body = await readOptionalProjection(createRepo(context), pin.revision, pin.pinnedAtMs, ref)
      return options.resolveContext(session.id) === context && blockOptions(context, true).optionalSystemMaxBytes
        ? body
        : undefined
    },
    prebuild(context: MemoryIdentityContext): Promise<void> {
      // Through the cache, so the shutdown drain's cache.settled() also waits for this HEAD read (#11135).
      return cache.track(async () => {
        const repo = createRepo(context)
        const head = await repo.head()
        if (head === null) return
        await cache.compile(repo, `${MEMORY_PROMPT_TEMPLATE}:${context.identity}`, blockOptions(context, true), head)
        if (options.resolveCompileWarnTokens?.(context.identity) !== undefined) await estimatePressure(repo, head)
      })
    },
  })
}

function hasSelectedMemory(payload: unknown): boolean {
  if (!isRecord(payload) || !isRecord(payload.systemPromptOptions)) return false
  const selected = payload.systemPromptOptions.selectedTools
  return Array.isArray(selected) && selected.includes("memory")
}

async function addMemoryPressureMetadata(
  block: string,
  revision: string | null,
  compileWarnTokens: number | undefined,
  estimate: (revision: string) => Promise<number>,
): Promise<string> {
  if (compileWarnTokens === undefined || revision === null) return block
  const tokens = await estimate(revision)
  const softThreshold = Math.floor(MEMORY_PRESSURE_SOFT_RATIO * compileWarnTokens)
  if (tokens < softThreshold) return block
  const percentage = Math.floor((tokens / compileWarnTokens) * 100)
  const line = `- ${MEMORY_PRESSURE_METADATA_TOKEN} system/ ~${tokens}/${compileWarnTokens} tokens (${percentage}% of advisory); trim or demote stale system/ blocks via the memory tool or run /dream`
  const metadataEnd = block.lastIndexOf("</memory_metadata>")
  if (metadataEnd < 0) return `${block}\n${line}`
  return `${block.slice(0, metadataEnd)}${line}\n${block.slice(metadataEnd)}`
}

/** A preview composes the real turn's bytes (same revision, same expiry instant) without touching the pin. */
async function previewTurn(
  pins: ProjectionPins,
  input: Parameters<ProjectionPins["peek"]>[0],
): Promise<ProjectionTurn> {
  const { revision, asOfMs } = await pins.peek(input)
  return { revision, asOfMs, expiryNoticedThroughMs: asOfMs, nowMs: asOfMs }
}

function defaultCreateRepo(context: MemoryIdentityContext): GitMemoryRepo {
  return new GitMemoryRepo({ dir: context.identityPaths.repo, agentId: context.identity })
}

function readSystemPrompt(payload: unknown): string | undefined {
  if (!isRecord(payload)) return undefined
  if (payload.type !== "before_agent_start") return undefined
  return typeof payload.systemPrompt === "string" ? payload.systemPrompt : undefined
}

async function readPromptSession(eventCtx: unknown): Promise<MemoryPromptSession | undefined> {
  if (!isRecord(eventCtx)) return undefined
  const manager = isRecord(eventCtx.sessionManager) ? eventCtx.sessionManager : undefined
  if (manager === undefined) return undefined
  const getSessionId = manager.getSessionId
  const getBranch = manager.getBranch
  if (typeof getSessionId !== "function" || typeof getBranch !== "function") return undefined
  const id = Reflect.apply(getSessionId, manager, [])
  const branch: unknown = await Reflect.apply(getBranch, manager, [])
  if (typeof id !== "string" || id.length === 0 || !Array.isArray(branch)) return undefined
  return { id, compactedMessageCount: countCompactedMessages(branch), branch }
}

/**
 * The branch carries summarized-out entries alongside the live ones, so its length says nothing about
 * what left the context. Senpi's live context starts at the latest compaction's `firstKeptEntryId`;
 * the messages before that entry are the ones the model can no longer see. A branch whose kept id is
 * gone (an older compaction's entries pruned from this path) falls back to the compaction entry.
 */
function countCompactedMessages(branch: readonly unknown[]): number {
  let compactionIndex = -1
  let firstKeptEntryId: string | undefined
  for (const [index, entry] of branch.entries()) {
    if (!isRecord(entry) || entry.type !== "compaction") continue
    compactionIndex = index
    firstKeptEntryId = typeof entry.firstKeptEntryId === "string" ? entry.firstKeptEntryId : undefined
  }
  if (compactionIndex < 0) return 0
  const keptIndex =
    firstKeptEntryId === undefined ? -1 : branch.findIndex((entry) => isRecord(entry) && entry.id === firstKeptEntryId)
  const boundary = keptIndex < 0 ? compactionIndex : keptIndex
  return branch.slice(0, boundary).filter((entry) => isRecord(entry) && entry.type === "message").length
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value)
}

/** `repo` with `head()` answered by one shared read; every other member is the repository's own. */
function withHeadReadOnce(repo: GitMemoryRepo): GitMemoryRepo {
  let head: Promise<string | null> | undefined
  return new Proxy(repo, {
    get(target, property, receiver) {
      if (property === "head") {
        return () =>
          (head ??= target.head().catch((error: unknown) => {
            head = undefined
            throw error
          }))
      }
      const value = Reflect.get(target, property, receiver)
      return typeof value === "function" ? value.bind(target) : value
    },
  })
}
