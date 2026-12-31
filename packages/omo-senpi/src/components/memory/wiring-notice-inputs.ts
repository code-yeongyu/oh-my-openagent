import {
  consumeAgreementsNoticeDelta,
  consumeSoulNoticeDelta,
  agreementId,
  type GitMemoryRepo,
  type SoulNotice,
} from "@oh-my-opencode/memory-core"
import type { OmoMemorySettings } from "@oh-my-opencode/omo-config-core"

import {
  AGREEMENT_FLAGGED_ENTRY_TYPE,
  type AgreementNoticeRecord,
  type AgreementPromptNotice,
} from "./agreement-notice"
import type { MemoryIdentityContext } from "./context"

type NoticeInput<T> = (repo: GitMemoryRepo, sessionId: string, identity: string) => Promise<T | undefined>

export interface MemoryNoticeInputs {
  readonly resolveSoulNotice: NoticeInput<SoulNotice>
  readonly resolveAgreementsNotice: NoticeInput<readonly AgreementPromptNotice[]>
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
      // Only an interactive session may consume a person's pending notices.
      if (context === undefined || context.oneShot || input.canDeliverAgreements?.(sessionId) === false)
        return undefined
      const settings = input.loadSettings()
      const override = settings.agents[identity]?.agreements
      if (!(override?.enabled ?? settings.agreements.enabled)) return undefined
      const append = input.appendEntry
      if (!append) return undefined
      const refusals: AgreementPromptNotice[] = []
      const flagged = await consumeAgreementsNoticeDelta(repo, {
        needsHumanThreshold: override?.needs_human_threshold ?? settings.agreements.needs_human_threshold,
        noticesDir: context.identityPaths.notices,
        locksDir: context.identityPaths.locks,
        ...warnSink,
        onNotice: (item) =>
          append(AGREEMENT_FLAGGED_ENTRY_TYPE, {
            id: item.id,
            text: item.text,
            n: item.n,
            by: item.by,
            ...(item.proposal ? { proposal: item.proposal } : {}),
            ...(item.cap ? { cap: item.cap } : {}),
          }),
        onRefusal: async (notice) => {
          await append(AGREEMENT_FLAGGED_ENTRY_TYPE, notice)
          refusals.push({ ...notice, id: agreementId(notice.text) })
        },
      })
      const modelNotices = [...refusals, ...flagged.filter((item) => !item.proposal)]
      return modelNotices.length === 0 ? undefined : modelNotices
    },
  }
}
