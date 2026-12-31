import type { EntryRenderer } from "@code-yeongyu/senpi"
import { hasAgentMarker, stripDisplayControls, type DreamBudgetMiss } from "@oh-my-opencode/memory-core"
import { dreamBudget } from "@oh-my-opencode/memory-core/completion-links"
import type { MemoryExtensionAPI } from "./capabilities"
import { activeBranchEntries } from "./memory-tool-provenance"
import { textOf } from "./recall-session-read"
import { branchEntryCount, isRecord } from "./wiring-context"
import { noticeComponent, normalizeRendererText } from "./worker/entry-renderers"

export async function appendDreamBudgetNotice(
  pi: MemoryExtensionAPI,
  eventCtx: unknown,
  entryType: string,
  miss: DreamBudgetMiss,
  current: () => boolean,
): Promise<boolean> {
  const before = branchEntryCount(eventCtx)
  const branch = await activeBranchEntries(eventCtx)
  const entry = branch?.findLast(
    (item) => isRecord(item) && item.type === "message" && isRecord(item.message) && item.message.role === "user",
  )
  if (!isRecord(entry) || entry.inputAttribution !== "user" || !isRecord(entry.message)) return false
  const text = textOf(entry.message.content)
  if (!text.trim() || hasAgentMarker(text) || !current() || branchEntryCount(eventCtx) !== before) return false
  pi.appendEntry(entryType, miss)
  if (branchEntryCount(eventCtx) <= before) throw new Error("Dream notice was not appended")
  return true
}

export const renderDreamBudget: EntryRenderer<DreamBudgetMiss> = (entry, options, theme) => {
  const miss = entry.data
  if (!dreamBudget.isDreamBudgetMiss(miss)) return undefined
  const date = new Date(miss.at).toISOString().split("T")[0]
  return noticeComponent(
    {
      glyph: "!",
      title: "Dream missed the system memory target",
      tone: "warning",
      why: `The dream on ${date} estimated ${miss.totalTokens} tokens in system/. Its target was below ${miss.targetTokens}.`,
      extra: miss.files.map(({ path, tokens }) => ({
        text: `${stripDisplayControls(normalizeRendererText(path))} · ${tokens} tokens`,
      })),
    },
    options,
    theme,
  )
}
