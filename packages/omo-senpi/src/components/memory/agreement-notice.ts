// Agreement notices for the person. Like soul-notice.ts, this is a NON-MODEL-FACING session entry
// (appendEntry + registerEntryRenderer); sendMessage is never used because senpi turns it into
// user-role model context. The agent learns about the same flag through the <memory_notice> line.

import { wrapTextWithAnsi } from "@earendil-works/pi-tui"
import { renderAgreementRefusal, type AgreementRefusal, type AgreementItem } from "@oh-my-opencode/memory-core"
import type { EntryRenderer } from "@code-yeongyu/senpi"

import { displayLine } from "./commands/types"
import { joinFields, noticeComponent } from "./worker/entry-renderers"

export const AGREEMENT_FLAGGED_ENTRY_TYPE = "omo-memory:agreement-flagged"

export interface AgreementFlaggedRecord {
  readonly id: string
  readonly text: string
  readonly n: number
  readonly proposal?: string
  readonly cap?: "evicted"
  readonly by: "human" | "agent"
}

export type AgreementPromptNotice = AgreementItem | (AgreementRefusal & { readonly id: string })
export type AgreementNoticeRecord = AgreementFlaggedRecord | AgreementRefusal

export const renderAgreementFlaggedEntry: EntryRenderer<AgreementNoticeRecord> = (entry, options, theme) => {
  const record = entry.data
  if (!record) return undefined
  if ("maxItems" in record) {
    const line = displayLine(renderAgreementRefusal(record))
    return {
      render: (width: number) => wrapTextWithAnsi(theme.fg("warning", line), width),
      invalidate: () => {},
    }
  }
  const text = displayLine(record.text)
  const id = displayLine(record.id)
  if (record.proposal)
    return noticeComponent(
      {
        glyph: "?",
        title: "Retire this agreement?",
        tone: "warning",
        why: text,
        extra: [
          { text: displayLine(record.proposal) },
          { text: "It stays active unless you run /agreements retire " + id },
        ],
      },
      options,
      theme,
    )
  if (record.cap)
    return noticeComponent(
      {
        glyph: "!",
        title: "Agreement retired at the limit",
        tone: "warning",
        why: text,
        extra: [{ text: "Bring it back with /agreements restore " + id }],
      },
      options,
      theme,
    )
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
