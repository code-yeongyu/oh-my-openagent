import { hasDreamBudgetHistory, touchesSoulPath, type MemoryToolCommit } from "@oh-my-opencode/memory-core"
import { readSessionRole } from "@oh-my-opencode/senpi-task"

import { branchEntryCount, isRecord, sessionIdFrom } from "./wiring-context"
import type { MemoryExtensionAPI } from "./capabilities"
import type { MemoryIdentityContext } from "./context"
import { SOUL_UPDATED_ENTRY_TYPE, renderSoulUpdatedEntry, type SoulUpdatedRecord } from "./soul-notice"
import { DREAM_BUDGET_ENTRY_TYPE, renderDreamBudget } from "./dream-budget-notice"
import { AGREEMENT_FLAGGED_ENTRY_TYPE, renderAgreementFlaggedEntry } from "./agreement-notice"

export interface MemoryNoticeWiringOptions {
  readonly resolveContext: (sessionId: string) => MemoryIdentityContext | undefined
  readonly resolveEditNotice: (identity: string) => boolean
}

export interface MemoryNoticeWiring {
  register(pi: MemoryExtensionAPI): void
  onCommit(context: MemoryIdentityContext, commit: MemoryToolCommit): void
}

function leafId(eventCtx: unknown): string | undefined {
  if (!isRecord(eventCtx) || !isRecord(eventCtx.sessionManager)) return
  const manager = eventCtx.sessionManager
  const id: unknown = typeof manager.getLeafId === "function" ? manager.getLeafId() : undefined
  return typeof id === "string" && id ? id : undefined
}

export function createMemoryNoticeWiring(options: MemoryNoticeWiringOptions): MemoryNoticeWiring {
  let api: MemoryExtensionAPI | undefined

  return {
    register(pi): void {
      api = pi
      pi.registerEntryRenderer(SOUL_UPDATED_ENTRY_TYPE, renderSoulUpdatedEntry)
      pi.registerEntryRenderer(AGREEMENT_FLAGGED_ENTRY_TYPE, renderAgreementFlaggedEntry)
      pi.registerEntryRenderer(DREAM_BUDGET_ENTRY_TYPE, renderDreamBudget)
      const successful = new WeakMap<MemoryIdentityContext, string>()
      pi.on("agent_end", (payload, eventCtx) => {
        const id = sessionIdFrom(eventCtx)
        const context = id && options.resolveContext(id)
        if (!context || !isRecord(payload)) return
        const last = Array.isArray(payload.messages) ? payload.messages.at(-1) : undefined
        const failed = isRecord(last) && (last.stopReason === "error" || last.stopReason === "aborted")
        const leaf = leafId(eventCtx)
        if (!leaf || payload.aborted || payload.willRetry || failed) successful.delete(context)
        else successful.set(context, leaf)
      })
      pi.on(
        "agent_settled",
        async (payload, eventCtx) => {
          const id = sessionIdFrom(eventCtx)
          if (!id) return
          const context = options.resolveContext(id)
          if (!context) return
          const ended = successful.get(context)
          successful.delete(context)
          if (!ended || context.oneShot || readSessionRole(pi) !== undefined) return
          const settled = leafId(eventCtx)
          if (!settled) return
          if (branchEntryCount(eventCtx) === 0 || (isRecord(payload) && payload.fallbackExhausted)) return
          if (!(await hasDreamBudgetHistory(context.identityPaths))) return
          let runtime: typeof import("./commands/runtime")
          try {
            runtime = await import("#omo-memory-commands-runtime")
            if (!runtime.deliverDreamBudgetNotice) throw new Error("Missing dream budget notice")
          } catch (error) {
            console.warn("Could not load dream budget notice", error)
            return
          }
          await runtime.deliverDreamBudgetNotice(
            pi,
            eventCtx,
            context.identityPaths,
            { ended, settled },
            () =>
              sessionIdFrom(eventCtx) === id && options.resolveContext(id) === context && leafId(eventCtx) === settled,
          )
        },
        { hookLabel: "memory.dreamBudget" },
      )
    },
    onCommit(context, commit): void {
      if (api === undefined) return
      if (touchesSoulPath(commit.affectedPaths) && options.resolveEditNotice(context.identity)) {
        api.appendEntry(SOUL_UPDATED_ENTRY_TYPE, {
          sha: commit.sha,
          subject: commit.subject,
          affectedPaths: commit.affectedPaths,
        } satisfies SoulUpdatedRecord)
      }
    },
  }
}
