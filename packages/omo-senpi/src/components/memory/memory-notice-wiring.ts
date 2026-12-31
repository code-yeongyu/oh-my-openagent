import type { EntryRenderer } from "@code-yeongyu/senpi"
import {
  deliverDreamBudgetMiss,
  hasAgentMarker,
  stripDisplayControls,
  touchesSoulPath,
  type DreamBudgetMiss,
  type MemoryToolCommit,
} from "@oh-my-opencode/memory-core"
import { readSessionRole } from "@oh-my-opencode/senpi-task"

import { branchEntryCount, isRecord, sessionIdFrom } from "./wiring-context"
import { noticeComponent, normalizeRendererText } from "./worker/entry-renderers"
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
      const inputs = new Map<string, { id: string; person: boolean }>()
      const sessions = new Map<string, { ready: boolean }>()
      pi.on("input", (payload, eventCtx) => {
        if (!isRecord(payload) || typeof payload.inputId !== "string" || readSessionRole(pi) !== undefined) return
        const id = sessionIdFrom(eventCtx)
        const person =
          payload.attribution === "user" && !(typeof payload.text === "string" && hasAgentMarker(payload.text))
        if (id) inputs.set(payload.inputId, { id, person })
      })
      pi.on("input_disposition", (payload) => {
        if (!isRecord(payload) || typeof payload.inputId !== "string") return
        const input = inputs.get(payload.inputId)
        inputs.delete(payload.inputId)
        if (!input || (payload.disposition !== "started" && payload.disposition !== "queued")) return
        if (input.person) sessions.set(input.id, { ready: false })
        else sessions.delete(input.id)
      })
      pi.on("session_shutdown", (_payload, eventCtx) => {
        const id = sessionIdFrom(eventCtx)
        if (!id) return
        sessions.delete(id)
        for (const [key, owner] of inputs) if (owner.id === id) inputs.delete(key)
      })
      pi.on("agent_end", (payload, eventCtx) => {
        const id = sessionIdFrom(eventCtx)
        const turn = id && sessions.get(id)
        if (!turn || !isRecord(payload)) return
        const last = Array.isArray(payload.messages) ? payload.messages.at(-1) : undefined
        const failed = isRecord(last) && (last.stopReason === "error" || last.stopReason === "aborted")
        turn.ready = !payload.aborted && !payload.willRetry && !failed
      })
      pi.on(
        "agent_settled",
        async (payload, eventCtx) => {
          const id = sessionIdFrom(eventCtx)
          if (!id) return
          const turn = sessions.get(id)
          if (!turn?.ready || branchEntryCount(eventCtx) === 0 || (isRecord(payload) && payload.fallbackExhausted))
            return
          turn.ready = false
          const context = options.resolveContext(id)
          if (!context || context.oneShot) return
          const done = await deliverDreamBudgetMiss(context.identityPaths, (miss) => {
            if (sessions.get(id) !== turn || options.resolveContext(id) !== context)
              throw new Error("Dream notice session changed")
            const before = branchEntryCount(eventCtx)
            pi.appendEntry(DREAM_BUDGET_ENTRY_TYPE, miss)
            if (branchEntryCount(eventCtx) <= before) throw new Error("Dream notice was not appended")
          })
          if (done && sessions.get(id) === turn) sessions.delete(id)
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

const renderDreamBudget: EntryRenderer<DreamBudgetMiss> = (entry, options, theme) => {
  const miss = entry.data
  if (!miss) return undefined
  return noticeComponent(
    {
      glyph: "!",
      title: "Dream missed the system memory target",
      tone: "warning",
      why: `The dream on ${miss.at.slice(0, 10)} estimated ${miss.totalTokens} tokens in system/. Its target was below ${miss.targetTokens}.`,
      extra: miss.files.map(({ path, tokens }) => ({
        text: `${stripDisplayControls(normalizeRendererText(path))} · ${tokens} tokens`,
      })),
    },
    options,
    theme,
  )
}
