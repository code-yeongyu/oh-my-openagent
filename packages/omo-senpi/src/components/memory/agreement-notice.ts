// Needs-human surface for the person. Like soul-notice.ts, this is a NON-MODEL-FACING session entry
// (appendEntry + registerEntryRenderer); sendMessage is never used because senpi turns it into
// user-role model context. The agent learns about the same flag through the <memory_notice> line.

import { wrapTextWithAnsi } from "@earendil-works/pi-tui"
import { renderAgreementRefusal, stripDisplayControls, type AgreementRefusal } from "@oh-my-opencode/memory-core"
import type { EntryRenderer } from "@code-yeongyu/senpi"

import { joinFields, noticeComponent, normalizeRendererText } from "./worker/entry-renderers"

export const AGREEMENT_FLAGGED_ENTRY_TYPE = "omo-memory:agreement-flagged"

export interface AgreementFlaggedRecord {
  readonly id: string
  readonly text: string
  readonly n: number
  readonly by: "human" | "agent"
}

export type AgreementNoticeRecord = AgreementFlaggedRecord | AgreementRefusal

export const renderAgreementFlaggedEntry: EntryRenderer<AgreementNoticeRecord> = (entry, options, theme) => {
  const record = entry.data
  if (!record) return undefined
  const text = stripDisplayControls(normalizeRendererText(record.text))
  if ("maxItems" in record) {
    const line = renderAgreementRefusal({ ...record, text })
    return {
      render: (width: number) => wrapTextWithAnsi(theme.fg("warning", line), width),
      invalidate: () => {},
    }
  }
  const id = normalizeRendererText(record.id)
  return noticeComponent(
    {
      glyph: "!",
      title: "Agreement needs review",
      tone: "warning",
      why: `"${text}" (recorded x${record.n})`,
      extra: [
        { text: `/agreements explain ${id} shows what the count means.`, tone: "dim" as const },
        {
          text: `/agreements ack ${id} resets the count; /agreements drop ${id} removes the item.`,
          tone: "dim" as const,
        },
      ],
      detail: joinFields([id, record.by === "human" ? "written by you" : "learned by the agent"]),
    },
    options,
    theme,
  )
}
