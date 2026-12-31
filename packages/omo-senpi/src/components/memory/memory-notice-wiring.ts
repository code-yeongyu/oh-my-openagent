import { join } from "node:path"
import type { EntryRenderer } from "@code-yeongyu/senpi"
import {
  createLockRecord,
  isDreamBudgetMiss,
  noticeLockPath,
  touchesSoulPath,
  withLock,
  type DreamBudgetMiss,
  type MemoryIdentityPaths,
  type MemoryToolCommit,
} from "@oh-my-opencode/memory-core"
import { existsSync, readdir, rename } from "@oh-my-opencode/memory-core/fs"
import { readSessionRole } from "@oh-my-opencode/senpi-task"

import { isRecord, sessionIdFrom } from "./wiring-context"
import { noticeComponent, normalizeRendererText } from "./worker/entry-renderers"
import { readRunJson, unlinkRunArtifact } from "./worker/run-artifacts"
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
      let budgetRendererRegistered = false
      pi.on("input", async (payload, eventCtx) => {
        if (!isRecord(payload) || payload.attribution !== "user" || readSessionRole(pi) !== undefined) return
        const id = sessionIdFrom(eventCtx)
        if (id === undefined) return
        const context = options.resolveContext(id)
        if (!context || context.oneShot) return
        await deliverBudgetNotices(context.identityPaths, (miss) => {
          if (options.resolveContext(id) !== context) throw new Error("Dream notice session changed")
          if (!budgetRendererRegistered) {
            pi.registerEntryRenderer(DREAM_BUDGET_ENTRY_TYPE, renderDreamBudget)
            budgetRendererRegistered = true
          }
          pi.appendEntry(DREAM_BUDGET_ENTRY_TYPE, miss)
        })
      })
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
      why: `system/ uses about ${miss.totalTokens} tokens. The target is below ${miss.targetTokens}.`,
      extra: miss.files.map(({ path, tokens }) => ({ text: `${normalizeRendererText(path)} · ${tokens} tokens` })),
    },
    options,
    theme,
  )
}

// The next user input drains completed dreams even if the pressure gate stays closed.
// Serialize consumers across sessions and leave the notice pending if appendEntry throws.
async function deliverBudgetNotices(
  paths: MemoryIdentityPaths,
  append: (miss: DreamBudgetMiss) => void,
): Promise<void> {
  const dir = join(paths.notices, "dream-budget", "pending")
  if (!existsSync(dir)) return
  const names = (await readdir(dir)).filter((name) => name.endsWith(".json"))
  if (names.length === 0) return
  await withLock(
    noticeLockPath(paths.locks),
    await createLockRecord("dream budget notice"),
    async () => {
      for (const name of names) {
        const pending = join(dir, name)
        const shown = join(paths.notices, "dream-budget", name)
        if (existsSync(shown)) {
          await unlinkRunArtifact(pending)
          continue
        }
        const miss = await readRunJson<unknown>(pending)
        if (!isDreamBudgetMiss(miss) || name !== `${miss.systemTree}.json`)
          throw new Error("Invalid dream budget notice")
        append(miss)
        await rename(pending, shown)
      }
    },
    { waitTimeoutMs: 2_000 },
  )
}
