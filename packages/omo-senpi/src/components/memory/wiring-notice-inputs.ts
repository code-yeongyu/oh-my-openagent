import { consumeSoulNoticeDelta, type GitMemoryRepo, type SoulNotice } from "@oh-my-opencode/memory-core"
import type { OmoMemorySettings } from "@oh-my-opencode/omo-config-core"

import { AGREEMENT_FLAGGED_ENTRY_TYPE, type AgreementNoticeRecord } from "./agreement-notice"
import type { MemoryIdentityContext } from "./context"

type NoticeInput<T> = (repo: GitMemoryRepo, sessionId: string, identity: string) => Promise<T | undefined>

export interface MemoryNoticeInputs {
  readonly resolveSoulNotice: NoticeInput<SoulNotice>
  readonly resolveAgreementsNotice: NoticeInput<readonly AgreementNoticeRecord[]>
}

export function createMemoryNoticeInputs(input: {
  readonly resolveContext: (sessionId: string) => MemoryIdentityContext | undefined
  readonly loadSettings: () => OmoMemorySettings
  readonly canDeliverAgreements?: (sessionId: string) => boolean
  readonly appendEntry?: (customType: string, data: AgreementNoticeRecord) => void
  /** Receives memory-core's non-fatal watermark warnings; the host wires its component logger here. */
  readonly onWarn?: (message: string, detail?: unknown) => void
}): MemoryNoticeInputs {
  const bound = (sessionId: string, identity: string): MemoryIdentityContext | undefined => {
    const context = input.resolveContext(sessionId)
    return context === undefined || context.identity !== identity ? undefined : context
  }
  const warnSink = input.onWarn === undefined ? {} : { onWarn: input.onWarn }
  return {
    resolveSoulNotice: async (repo, sessionId, identity) => {
      const context = bound(sessionId, identity)
      if (context === undefined) return undefined
      return consumeSoulNoticeDelta(repo, {
        noticesDir: context.identityPaths.notices,
        locksDir: context.identityPaths.locks,
        ...warnSink,
      })
    },
    resolveAgreementsNotice: async (repo, sessionId, identity) => {
      const context = bound(sessionId, identity)
      const append = input.appendEntry
      if (!context || !append || context.oneShot || input.canDeliverAgreements?.(sessionId) === false) return
      const settings = input.loadSettings()
      const override = settings.agents[identity]?.agreements
      if (!(override?.enabled ?? settings.agreements.enabled)) return
      const { deliverNotices } = await import("#omo-memory-commands-runtime")
      return deliverNotices(repo, {
        noticesDir: context.identityPaths.notices,
        locksDir: context.identityPaths.locks,
        threshold: override?.needs_human_threshold ?? settings.agreements.needs_human_threshold,
        limit: override?.max_items ?? settings.agreements.max_items,
        append: (record) => append(AGREEMENT_FLAGGED_ENTRY_TYPE, record),
        ...warnSink,
      })
    },
  }
}
