import { createRequire } from "node:module"
import type { EntryRenderer } from "@code-yeongyu/senpi"
import {
  deliverDreamBudgetMiss,
  touchesSoulPath,
  type DreamBudgetMiss,
  type MemoryToolCommit,
} from "@oh-my-opencode/memory-core"
import { readSessionRole } from "@oh-my-opencode/senpi-task"

import { branchEntryCount, isRecord, sessionIdFrom } from "./wiring-context"
import type { MemoryExtensionAPI } from "./capabilities"
import type { MemoryIdentityContext } from "./context"
import { SOUL_UPDATED_ENTRY_TYPE, renderSoulUpdatedEntry, type SoulUpdatedRecord } from "./soul-notice"
import { AGREEMENT_FLAGGED_ENTRY_TYPE, renderAgreementFlaggedEntry } from "./agreement-notice"

export interface MemoryNoticeWiringOptions {
  readonly resolveContext: (sessionId: string) => MemoryIdentityContext | undefined
  readonly resolveEditNotice: (identity: string) => boolean
}

export interface MemoryNoticeWiring {
  register(pi: MemoryExtensionAPI): void
  onCommit(context: MemoryIdentityContext, commit: MemoryToolCommit): void
}

export function createMemoryNoticeWiring(options: MemoryNoticeWiringOptions): MemoryNoticeWiring {
  let api: MemoryExtensionAPI | undefined

  return {
    register(pi): void {
      api = pi
      pi.registerEntryRenderer(SOUL_UPDATED_ENTRY_TYPE, renderSoulUpdatedEntry)
      pi.registerEntryRenderer(AGREEMENT_FLAGGED_ENTRY_TYPE, renderAgreementFlaggedEntry)
      pi.registerEntryRenderer(DREAM_BUDGET_ENTRY_TYPE, renderDreamBudget)
      const successful = new WeakSet<MemoryIdentityContext>()
      pi.on("agent_end", (payload, eventCtx) => {
        const id = sessionIdFrom(eventCtx)
        const context = id && options.resolveContext(id)
        if (!context || !isRecord(payload)) return
        const last = Array.isArray(payload.messages) ? payload.messages.at(-1) : undefined
        const failed = isRecord(last) && (last.stopReason === "error" || last.stopReason === "aborted")
        if (payload.aborted || payload.willRetry || failed) successful.delete(context)
        else successful.add(context)
      })
      pi.on(
        "agent_settled",
        async (payload, eventCtx) => {
          const id = sessionIdFrom(eventCtx)
          if (!id) return
          const context = options.resolveContext(id)
          if (!context || !successful.delete(context) || context.oneShot || readSessionRole(pi) !== undefined) return
          if (branchEntryCount(eventCtx) === 0 || (isRecord(payload) && payload.fallbackExhausted)) return
          await deliverDreamBudgetMiss(context.identityPaths, async (miss) => {
            const runtime = noticeRuntime()
            if (!runtime) return false
            return runtime.appendDreamBudgetNotice(
              pi,
              eventCtx,
              DREAM_BUDGET_ENTRY_TYPE,
              miss,
              () => sessionIdFrom(eventCtx) === id && options.resolveContext(id) === context,
            )
          })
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

const DREAM_BUDGET_ENTRY_TYPE = "omo-memory:dream-budget"

// Restoring a transcript can render a saved entry synchronously before the first input.
const renderDreamBudget: EntryRenderer<DreamBudgetMiss> = (...args) => noticeRuntime()?.renderDreamBudget(...args)

function noticeRuntime(): typeof import("./commands/runtime") | undefined {
  try {
    const runtime: typeof import("./commands/runtime") = createRequire(import.meta.url)("#omo-memory-commands-runtime")
    if (!runtime.renderDreamBudget || !runtime.appendDreamBudgetNotice) throw new Error("Missing dream budget notice")
    return runtime
  } catch (error) {
    console.warn("Could not load dream budget notice", error)
    return undefined
  }
}
