import { realpathSync } from "node:fs"

import type { ChildModelRegistry, ChildProjectTrust, ParentState } from "@oh-my-opencode/senpi-task"
import {
  RELEASE_RUN_FENCE,
  type EnginePauseState,
  type EngineRunHoldContext,
  type RunRef,
} from "../../../../senpi-task/src/pause/ports"

import type { DialogUi } from "../../extension/types"

function isSameFolder(left: string, right: string): boolean {
  try {
    return realpathSync.native(left) === realpathSync.native(right)
  } catch {
    // A folder that is gone or unreadable is nobody's: its saved decision counts, if there is one.
    return false
  }
}

// Structural slice of senpi's ExtensionContext the task runtime reads. ExtensionContext satisfies it;
// tests pass a tiny fake. `ui` lives on ExtensionContext (event/command contexts), NOT ExtensionAPI,
// so it is captured here on entry and cleared on switch/shutdown (the todo-18 bridge constraint).
// modelRegistry is the CONCRETE senpi ModelRegistry: the planner reads it through its structural port,
// and in-process children reuse this exact instance so they inherit the parent's live provider set.
export interface LiveTaskContext extends EngineRunHoldContext {
  readonly cwd?: string
  readonly modelRegistry?: ChildModelRegistry
  readonly loadedExtensionPaths?: readonly string[]
  readonly model?: unknown
  readonly serviceTier?: unknown
  // senpi >= the effectiveServiceTier context field: the tier requests carry right now, fast mode
  // included. Older engines expose only `serviceTier`, which misses a session-flag fast mode.
  readonly effectiveServiceTier?: unknown
  readonly ui?: CapturedUi
  readonly mode?: string
  readonly hasUI?: boolean
  readonly sessionManager?: {
    getSessionId(): string
    getSessionFile?(): string | undefined
  }
  isIdle?(): boolean
  isProjectTrusted?(): boolean
  readonly session?: { readonly grants: ReadonlySet<string> | undefined }
}

// The slice of senpi's ExtensionUIContext the task component drives (setStatus/setWidget power the
// footer + below-editor widget, select/confirm power /task-kill, notify powers headless-safe warnings).
// senpi's real ExtensionUIContext satisfies this structurally.
export interface CapturedUi extends DialogUi {
  notify(message: string, type?: "info" | "warning" | "error"): void
  setStatus(key: string, text: string | undefined): void
  // senpi#2471: absent on engines before it, so the footer simply shows no subagent figure there.
  setSubagentCost?(costUsd: number | undefined): void
  setWidget(key: string, content: string[] | undefined, options?: { placement?: "belowEditor" | "aboveEditor" }): void
}

export function notifyTaskUser(
  context: Pick<LiveTaskContext, "mode" | "ui">,
  notice: string,
  level: "info" | "warning",
): void {
  if (context.mode === "print" || context.mode === "json") process.stderr.write(`${notice}\n`)
  else context.ui?.notify(notice, level)
}

export type ParentTransition = "compacting" | "session_switching" | "session_shutdown" | undefined

export type ParentServiceTier = "auto" | "flex" | "priority"

function isParentServiceTier(value: unknown): value is ParentServiceTier {
  return value === "auto" || value === "flex" || value === "priority"
}

function asParentServiceTier(value: unknown): ParentServiceTier | undefined {
  return isParentServiceTier(value) ? value : undefined
}

/**
 * Mutable holder for the latest live-context facts. The manager's planner and in-process runner are
 * constructed once at registration, but resolve model/registry lazily through this holder; the
 * completion bridge reads parentState from it. A captured UI handle powers headless-safe notifies.
 */
export class TaskRuntimeContext {
  #cwd: string
  #modelRegistry: ChildModelRegistry | undefined
  #modelContext: Pick<LiveTaskContext, "model" | "getPauseState" | "fenceRun" | typeof RELEASE_RUN_FENCE> | undefined
  #loadedExtensionPaths: readonly string[] = []
  #parentServiceTier: ParentServiceTier | undefined
  #idle = true
  #transition: ParentTransition
  #ui: CapturedUi | undefined
  #sessionId: string | undefined
  #sessionFile: string | undefined
  #mode: string | undefined
  #hasSessionUi = false
  #hasSessionMode = false
  #projectTrusted: boolean | undefined
  #readsContextFiles = true

  constructor(cwd: string) {
    this.#cwd = cwd
  }

  captureFrom(ctx: LiveTaskContext): void {
    this.#modelContext = ctx
    if (typeof ctx.cwd === "string" && ctx.cwd.length > 0) this.#cwd = ctx.cwd
    if (ctx.modelRegistry !== undefined) this.#modelRegistry = ctx.modelRegistry
    if (ctx.loadedExtensionPaths !== undefined) this.#loadedExtensionPaths = ctx.loadedExtensionPaths
    if ("effectiveServiceTier" in ctx || "serviceTier" in ctx) {
      this.#parentServiceTier = asParentServiceTier(ctx.effectiveServiceTier) ?? asParentServiceTier(ctx.serviceTier)
    }
    if (ctx.sessionManager !== undefined) {
      const sessionId = ctx.sessionManager.getSessionId()
      if (sessionId !== this.#sessionId) {
        // Partial captures retain the shared UI and mode, but they cannot authorize a Resume notice.
        this.#hasSessionUi = false
        this.#hasSessionMode = false
      }
      this.#sessionId = sessionId
      this.#sessionFile = ctx.sessionManager.getSessionFile?.()
    }
    if (ctx.ui !== undefined) {
      this.#ui = ctx.ui
      this.#hasSessionUi = ctx.sessionManager !== undefined
    }
    if (typeof ctx.mode === "string") {
      this.#mode = ctx.mode
      this.#hasSessionMode = ctx.sessionManager !== undefined
    }
    if (typeof ctx.isIdle === "function") this.#idle = ctx.isIdle()
    if (typeof ctx.isProjectTrusted === "function") this.#projectTrusted = ctx.isProjectTrusted()
    if (ctx.session !== undefined) this.#readsContextFiles = ctx.session.grants?.has("context.files") ?? true
  }

  clearUi(): void {
    this.#ui = undefined
  }

  setTransition(transition: ParentTransition): void {
    this.#transition = transition
  }

  cwd(): string {
    return this.#cwd
  }

  modelRegistry(): ChildModelRegistry | undefined {
    return this.#modelRegistry
  }

  // Retain the host context's live getter: fallback can replace its model before a queued wake lands.
  parentModel(): string | undefined {
    const model = this.#modelContext?.model
    if (typeof model === "string") return model
    if (typeof model !== "object" || model === null || !("id" in model)) return undefined
    return typeof model.id === "string" ? model.id : undefined
  }

  getPauseState(): EnginePauseState | undefined {
    return this.#modelContext?.getPauseState?.()
  }

  fenceRun(runRef: RunRef): void {
    const context = this.#modelContext
    if (context?.fenceRun === undefined) throw new Error("engine run fences are unavailable")
    context.fenceRun(runRef)
  }

  // Feature-detected: an engine without it keeps the fence until the next human input or
  // resume_session. Answers whether the engine released it.
  releaseRunFence(runRef: RunRef): boolean {
    const release = this.#modelContext?.[RELEASE_RUN_FENCE]
    if (release === undefined) return false
    release(runRef)
    return true
  }

  loadedExtensionPaths(): readonly string[] {
    return this.#loadedExtensionPaths
  }

  // The parent session's effective request tier at the last captured event; a delegated child
  // inherits it (see fast-mode-inheritance.ts). Undefined until a context carrying a tier is seen.
  parentServiceTier(): ParentServiceTier | undefined {
    return this.#parentServiceTier
  }

  ui(): CapturedUi | undefined {
    return this.#ui
  }

  notifyResumeFailure(parentSessionId: string, text: string): boolean {
    if (
      this.#sessionId !== parentSessionId ||
      this.#transition === "session_switching" ||
      this.#transition === "session_shutdown"
    )
      return false
    const mode = this.#hasSessionMode ? this.#mode : undefined
    const ui = this.#hasSessionUi ? this.#ui : undefined
    if (mode !== "print" && mode !== "json" && ui === undefined) return false
    notifyTaskUser({ mode, ui }, text, "warning")
    return true
  }

  sessionId(): string | undefined {
    return this.#sessionId
  }

  sessionFile(): string | undefined {
    return this.#sessionFile
  }

  mode(): string | undefined {
    return this.#mode
  }

  // Whether the parent session's grants let it read instruction files; its in-process children get the same answer.
  readsContextFiles(): boolean {
    return this.#readsContextFiles
  }

  // The parent session's project-trust decision at the last captured event; undefined until seen.
  projectTrusted(): boolean | undefined {
    return this.#projectTrusted
  }

  /**
   * That decision for a child's folder. A yes was given for this session's folder and goes along to the same real folder
   * only; for any other one, also below it, the decision saved for that folder counts.
   */
  projectTrustFor(childFolder: string): ChildProjectTrust | undefined {
    if (this.#projectTrusted !== true) return this.#projectTrusted
    return isSameFolder(this.#cwd, childFolder) ? true : "saved"
  }

  parentState(): ParentState {
    if (this.#transition === "compacting") return { kind: "compacting" }
    if (this.#transition === "session_switching") return { kind: "session_switching" }
    if (this.#transition === "session_shutdown") return { kind: "session_shutdown" }
    return this.#idle ? { kind: "idle" } : { kind: "streaming" }
  }
}
