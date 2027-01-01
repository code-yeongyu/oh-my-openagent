import type { BeforeAgentStartEventResult } from "@code-yeongyu/senpi"
import { join } from "node:path"
import {
  expirySlot,
  GitMemoryRepo,
  MemoryBlockCache,
  markMemoryBlock,
  replaceMemoryBlock,
  stripMemoryBlock,
  type ExternalProjectionLimits,
  type MemoryExpiry,
} from "@oh-my-opencode/memory-core"
import { existsSync } from "@oh-my-opencode/memory-core/fs"

import type { AgreementNoticeRecord } from "./agreement-notice"
import type { MemoryIdentityContext } from "./context"
import { MEMORY_NOTICE_CUSTOM_TYPE } from "./memory-notice-type"
import { newlyExpired } from "./projection-expiry"
import {
  createProjectionPins,
  type ProjectionPinRecord,
  type ProjectionPins,
  type ProjectionRepinReason,
  type ProjectionTurn,
} from "./projection-pin"
import { renderMemoryNotice } from "./prompt-notice"
import { estimateSystemTokens, MEMORY_PRESSURE_SOFT_RATIO } from "./status"
import { readUi } from "./wiring-context"

export {
  MEMORY_AGREEMENT_METADATA_TOKEN,
  MEMORY_NUDGE_METADATA_TOKEN,
  MEMORY_SOUL_METADATA_TOKEN,
} from "./prompt-notice"
export const MEMORY_PROMPT_TEMPLATE = "omo-senpi:before_agent_start:v3"
export { MEMORY_NOTICE_CUSTOM_TYPE } from "./memory-notice-type"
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
  readonly questionTurn?: (payload: unknown, eventCtx: unknown, id: string) => { sender?: { id: string } } | undefined
  readonly reserveQuestions?: (
    context: MemoryIdentityContext,
    person: { sender?: { id: string } },
    used: number,
  ) => Promise<string | undefined>
  readonly resolveCompileWarnTokens?: (identity: string) => number
  readonly resolveAgreementThreshold?: (identity: string) => number
  readonly resolveProjectionLimits?: (identity: string) => ExternalProjectionLimits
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
  ) => Promise<readonly AgreementNoticeRecord[] | undefined>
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
}

export function createMemoryPromptHandler(options: MemoryPromptInjectionOptions): MemoryPromptHandler {
  const cache = options.cache ?? new MemoryBlockCache()
  const pins = options.pins ?? createProjectionPins()
  const recordPin = options.recordPin ?? (() => undefined)
  const createRepo = options.createRepo ?? defaultCreateRepo
  const repositoryNoticeSessions = new Set<string>()
  // The pressure estimate follows the compiled block's revision and expiry slot. Without
  // this memo every prompt listed the tree and read every system blob again (one git process each):
  // 45 git spawns between Enter and the provider request in a 2.7k-commit identity.
  const pressureEstimates = new Map<string, Promise<number>>()
  // Persisted with the compiled block: a relaunch reads the estimate of a commit instead of listing its tree again.
  // A prompt and a prebuild share the estimate of a revision, also while it is still being read.
  const estimatePressure = (
    repo: GitMemoryRepo,
    revision: string,
    expiries: readonly MemoryExpiry[],
    asOfMs: number,
    agreementNow: number,
    degraded: readonly string[],
  ): Promise<number> => {
    // A degraded compile may have dropped an unreadable file from the expiry catalogue, so the slot derived
    // now could be an earlier slot of a complete compile. Estimate for this moment without the shared cache.
    if (degraded.length > 0) return cache.track(() => estimateSystemTokens(repo, revision, asOfMs, agreementNow))
    const slot = expirySlot(expiries, asOfMs, agreementNow)
    const key = `system-projection:${revision}:${slot}`
    let pending = pressureEstimates.get(key)
    if (pending === undefined) {
      // estimateSystemTokens throws on a failed read, so a stored estimate is always the commit's own.
      pending = cache
        .remember(repo, key, revision, async () => ({
          value: String(await estimateSystemTokens(repo, revision, asOfMs, agreementNow)),
          persist: true,
        }))
        .then(Number)
      pressureEstimates.set(key, pending)
      pending.catch(() => pressureEstimates.delete(key))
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
  const blockOptions = (context: MemoryIdentityContext) => {
    const projection = options.resolveProjectionLimits?.(context.identity)
    return {
      agentId: context.identity,
      agreementThreshold: options.resolveAgreementThreshold?.(context.identity),
      ...(projection === undefined ? {} : { projection }),
    }
  }
  async function project(
    repo: GitMemoryRepo,
    session: MemoryPromptSession,
    context: MemoryIdentityContext,
    preview: boolean,
  ) {
    const head = await repo.head()
    // A not-yet-initialized identity is normal; a Git repository without HEAD is not.
    if (head === null && existsSync(join(repo.dir, ".git"))) return undefined
    const pinInput = { repo, sessionId: session.id, branch: session.branch, head }
    const turn = preview ? await previewTurn(pins, pinInput) : await pins.advance({ ...pinInput, record: recordPin })
    const { block, expiries, degraded } = await cache.compileWithExpiries(
      repo,
      `${MEMORY_PROMPT_TEMPLATE}:${context.identity}`,
      blockOptions(context),
      turn.revision,
      turn.asOfMs,
      turn.nowMs,
    )
    const pressureBlock = await addMemoryPressureMetadata(
      block,
      turn.revision,
      options.resolveCompileWarnTokens?.(context.identity),
      (revision) => estimatePressure(repo, revision, expiries, turn.asOfMs, turn.nowMs, degraded),
    )
    return { turn, expiries, pressureBlock }
  }
  const handler = async (payload: unknown, eventCtx?: unknown): Promise<BeforeAgentStartEventResult | undefined> => {
    const preview = isRecord(payload) && payload.preview === true
    const systemPrompt = readSystemPrompt(payload)
    if (systemPrompt === undefined) return undefined
    const session = await readPromptSession(eventCtx)
    if (session === undefined) return undefined
    const context = options.resolveContext(session.id)
    if (context === undefined) return undefined

    // Projection, nudge and soul share one HEAD. Agreement delivery reads the tree under its device lock.
    const repo = withHeadReadOnce(createRepo(context))
    const ui = !preview && !repositoryNoticeSessions.has(session.id) ? readUi(eventCtx) : undefined
    // Like the nudge reads (#9667), projection failures must not cross the extension boundary.
    const projection = await project(repo, session, context, preview).catch(() => undefined)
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
    const agreementNotices = preview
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
    if (expired.length > 0) pins.noticeExpiries({ sessionId: session.id, throughMs: turn.nowMs, record: recordPin })
    const notice = renderMemoryNotice({
      compactedMessageCount: session.compactedMessageCount,
      nudgeTurns,
      soulNotice,
      turn,
      expired,
      agreementNotices: agreementNotices ?? [],
    })
    const block = markMemoryBlock(context.identity, pressureBlock)
    let nextPrompt = replaceMemoryBlock(systemPrompt, block)
    const person = preview ? undefined : options.questionTurn?.(payload, eventCtx, session.id)
    if (person && !context.oneShot && context.binding.identity === context.identity && turn.revision !== null) {
      const used = Buffer.byteLength(block) + Buffer.byteLength(notice ?? "")
      const note = await noticeInput("agreements", session.id, () => options.reserveQuestions?.(context, person, used))
      if (note)
        nextPrompt = replaceMemoryBlock(systemPrompt, markMemoryBlock(context.identity, pressureBlock + "\n" + note))
    }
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
    prebuild(context: MemoryIdentityContext): Promise<void> {
      // Through the cache, so the shutdown drain's cache.settled() also waits for this HEAD read (#11135).
      return cache.track(async () => {
        const repo = createRepo(context)
        const head = await repo.head()
        if (head === null) return
        const at = Date.now()
        const { expiries, degraded } = await cache.compileWithExpiries(
          repo,
          `${MEMORY_PROMPT_TEMPLATE}:${context.identity}`,
          blockOptions(context),
          head,
          at,
        )
        if (options.resolveCompileWarnTokens?.(context.identity) !== undefined)
          await estimatePressure(repo, head, expiries, at, at, degraded)
      })
    },
  })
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
  const preview = await pins.peek(input)
  return { ...preview, expiryNoticedThroughMs: preview.asOfMs }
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
  const branch: unknown = await Reflect.apply(getBranch, manager, [undefined, { withoutImages: true }])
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
