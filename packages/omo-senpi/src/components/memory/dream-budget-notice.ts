import type { EntryRenderer } from "@code-yeongyu/senpi"
import { isDreamBudgetMiss, stripDisplayControls, type DreamBudgetMiss } from "@oh-my-opencode/memory-core"
import { noticeComponent, normalizeRendererText } from "./worker/entry-renderers"

export const DREAM_BUDGET_ENTRY_TYPE = "omo-memory:dream-budget"

export const renderDreamBudget: EntryRenderer<DreamBudgetMiss> = (entry, options, theme) => {
  const miss = entry?.data
  if (!isDreamBudgetMiss(miss)) return undefined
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
