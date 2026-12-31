// Shared seams for the memory slash-command suite.
//
// Handlers receive senpi's ExtensionCommandContext structurally (only the fields
// the suite reads) and return the rendered text; every user-visible line is ALSO
// pushed through ctx.ui.notify so read-only output never enters model context.

import {
  redactSecretLikeMaterial,
  stripDisplayControls,
  type GitExec,
  type MemoryIdentityPaths,
} from "@oh-my-opencode/memory-core"
import type { OmoConfig, OmoMemorySettings } from "@oh-my-opencode/omo-config-core"

import type { ComponentLogger } from "../../../extension/types"
import type { PeopleAskRunner } from "./people-ask"

export type NotifyLevel = "info" | "warning" | "error"

export interface MemoryCommandUi {
  notify(message: string, level?: NotifyLevel): void
  confirm?(title: string, message: string): Promise<boolean>
  select?(title: string, options: string[]): Promise<string | undefined>
}

/** Structural slice of senpi's ExtensionCommandContext the memory commands read. */
export interface MemoryCommandContext {
  readonly mode?: string
  readonly hasUI?: boolean
  readonly cwd?: string
  readonly agentDir?: string
  readonly ui?: MemoryCommandUi
  readonly sessionManager?: { getSessionId(): string }
  /** senpi's live model registry; `/people --ask` resolves its quick child through it. */
  readonly modelRegistry?: unknown
  waitForIdle?(): Promise<void>
}

export type MemoryCommandHandler = (args: string, ctx: MemoryCommandContext) => Promise<string>

export interface MemoryCommandIdentity {
  readonly identity: string
  readonly identityPaths: MemoryIdentityPaths
}

/** P22 trigger-wiring seam: a manual `/reflect` request the scheduler reserves or queues. */
export interface ManualReflectionRequest {
  readonly focus?: string
  readonly recentN?: number
  readonly conversationIds?: readonly string[]
}

export interface ReflectionRequestReceipt {
  readonly disposition: "reserved" | "pending"
  readonly runId: string
  /** A dead run that held the reflection lock was settled, so this request runs next (#10377). */
  readonly recoveredRunId?: string
  /** The lock is held by a run whose liveness cannot be proven; shown with the next step (#10377). */
  readonly stuck?: string
}

export interface ReflectionRequestSink {
  request(request: ManualReflectionRequest): Promise<ReflectionRequestReceipt>
}

export interface ManualDreamCommandRequest {
  readonly focus?: string
  readonly conversationIds?: readonly string[]
  readonly targetDoc?: string
}

export type DreamCommandOutcome =
  | { readonly fired: true; readonly runId: string; readonly status: "active" | "pending" }
  | { readonly fired: false; readonly rejection: string }

export interface DreamRequestSink {
  request(request: ManualDreamCommandRequest): Promise<DreamCommandOutcome>
}

/** `/facts retry` seam: triggers exactly ONE reconcile/launch attempt after an unpark. */
export interface FactsRetrySink {
  reconcile(): Promise<void>
}

export interface MemoryCommandSettings {
  readonly settings: OmoMemorySettings
  /** Path of the omo config file users edit to change memory settings. */
  readonly configPath?: string
  /** Full resolved config; `/people --ask` needs it to resolve the quick model category. */
  readonly config?: OmoConfig
}

export interface MemoryCommandDeps {
  readonly logger?: Pick<ComponentLogger, "error">
  /** Bound identity for a session; undefined when the session has no memory binding. */
  contextForSession(sessionId: string): MemoryCommandIdentity | undefined
  /** Config-resolved identity for `/memfs init`, which may run before any binding exists. */
  resolveIdentity?(): MemoryCommandIdentity | undefined
  loadSettings(): MemoryCommandSettings
  /** Prompt-assembly cache seam: busting makes the next agent run recompile from HEAD. */
  bustPromptCache(): void
  reflectionSink?: ReflectionRequestSink
  dreamSink?: DreamRequestSink
  /** Absent means `/facts retry` still clears records but cannot trigger a launch itself. */
  factsSink?: FactsRetrySink
  /** Senpi sessions root for `/search`; defaults to <agentDir>/sessions. */
  sessionsDir?(): string
  exec?: GitExec
  /** Dialectic-lite seam for `/people --ask`; defaults to a real quick child. */
  peopleAsk?: PeopleAskRunner
  /** Environment handed to command-spawned children; defaults to process.env. */
  env?: NodeJS.ProcessEnv
  now?(): number
  /** `/doctor --fix`: runs the stale reflection-lock reaper for the session's identity and returns its report lines. */
  reflectionLockFix?(sessionId: string, options: { readonly dryRun: boolean }): Promise<readonly string[]>
  /** Doctor stale-lock liveness probe; defaults to signal-0. */
  isProcessAlive?(pid: number): boolean
}

// Both are format characters, which the secret scanner reads as a boundary and as nothing at all.
const DROPPED = "\u200b"
const BLANK = "\u2060"

/**
 * Mask secrets while every character the display drops, and the odd blanks \v, \f and \r, still stand as a format
 * character: it can be the only boundary the scanner sees, or split a secret in two. Tabs and line breaks stay white
 * space, so the scanner never joins the words around them. Only a complete colour code goes as a whole. Any other
 * escape sequence keeps its text, so none can hide the condition of a rule.
 */
function plainText(text: string): string {
  const marked = text
    .split(/([\t\n\v\f\r])/)
    .map((part) => {
      if (part === "\t" || part === "\n") return part
      if (part === "\v" || part === "\f" || part === "\r") return BLANK
      const [start = "", ...rest] = part.split("\u001b")
      const pieces = [start, ...rest.map((piece) => piece.replace(/^\[[0-9;]+m/, ""))]
      return stripDisplayControls(pieces.join(DROPPED), DROPPED)
    })
    .join("")
  return redactSecretLikeMaterial(marked).replaceAll(DROPPED, "").replaceAll(BLANK, " ")
}

/** A stored field as plain text on one line. */
export function displayLine(line: string): string {
  return plainText(line).replace(/[\t\n]/g, " ")
}

/** Notify (when a UI is present) and return the same text for headless consumers. */
export function respond(ctx: MemoryCommandContext, text: string, level: NotifyLevel = "info"): string {
  const safe = plainText(text.replaceAll("\r\n", "\n"))
  ctx.ui?.notify(safe, level)
  return safe
}

export function sessionIdOf(ctx: MemoryCommandContext): string | undefined {
  return ctx.sessionManager?.getSessionId()
}

/** Bound identity required by most handlers; undefined yields an actionable error text. */
export function identityFor(deps: MemoryCommandDeps, ctx: MemoryCommandContext): MemoryCommandIdentity | undefined {
  const sessionId = sessionIdOf(ctx)
  if (sessionId === undefined) return undefined
  return deps.contextForSession(sessionId)
}

/** `/memfs init` fallback: bound identity first, then the config-resolved identity. */
export function identityForInit(deps: MemoryCommandDeps, ctx: MemoryCommandContext): MemoryCommandIdentity | undefined {
  return identityFor(deps, ctx) ?? deps.resolveIdentity?.()
}

export function requireIdentity(deps: MemoryCommandDeps, ctx: MemoryCommandContext): MemoryCommandIdentity | string {
  const identity = identityFor(deps, ctx)
  if (identity !== undefined) return identity
  return "memory is not bound to this session; start a session with memory enabled and retry"
}

/** Interactive = dialog-capable UI (senpi hasUI); noninteractive handlers require --force. */
export function isInteractive(ctx: MemoryCommandContext): boolean {
  return ctx.hasUI === true && typeof ctx.ui?.confirm === "function"
}

export function defaultIsProcessAlive(pid: number): boolean {
  try {
    process.kill(pid, 0)
    return true
  } catch {
    return false
  }
}
