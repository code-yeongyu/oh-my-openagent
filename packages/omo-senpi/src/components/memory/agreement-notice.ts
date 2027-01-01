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

export type AgreementNoticeRecord =
  AgreementFlaggedRecord | AgreementRefusal | { readonly text: string; readonly details: string }

export const renderAgreementFlaggedEntry: EntryRenderer<AgreementNoticeRecord | { wish: string }> = (
  entry,
  options,
  theme,
) => {
  const record = entry.data
  if (!record) return undefined
  if ("wish" in record)
    return {
      render: (width: number) =>
        record.wish
          .split("\n")
          .flatMap((line) =>
            wrapTextWithAnsi(theme.fg("warning", stripDisplayControls(normalizeRendererText(line))), width),
          ),
      invalidate: () => {},
    }
  const text = stripDisplayControls(normalizeRendererText(record.text))
  if ("maxItems" in record || "details" in record) {
    const line =
      "details" in record
        ? `"${text}" ${stripDisplayControls(record.details)}`
        : renderAgreementRefusal({ ...record, text })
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
