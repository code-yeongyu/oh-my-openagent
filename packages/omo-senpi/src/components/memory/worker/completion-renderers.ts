import type { EntryRenderer } from "@code-yeongyu/senpi"
import { buildNoticeBox, type NoticeSpec } from "@oh-my-opencode/senpi-task/notice-box"
import { normalizeRendererText } from "@oh-my-opencode/senpi-task/renderer-text"

import { rememberedTitle, shortSha } from "../memory-notice-spec"
import {
  REFLECTION_COMPLETION_ENTRY_TYPE,
  type ReflectionCompletionApi,
  type ReflectionCompletionRecord,
} from "./completion-contracts"
import { joinFields } from "./entry-renderers"
import { sanitizeReflectionReport, type ReflectionRecap } from "./reflection-recap"

// Reflection is background housekeeping: the transcript shows it only when memory actually
// changed or the completion gate dropped entries. Launch, empty, per-run
// failure and collapsed-summary entries are still journaled (the data and its RPC events are
// unchanged) but have no renderer, so they never draw. Repeated failures surface through the
// health and park alerts instead.

type ReflectionCompletionEntry = ReflectionCompletionRecord & { readonly recap?: ReflectionRecap }

export const renderReflectionCompletionEntry: EntryRenderer<ReflectionCompletionEntry> = (entry, options, theme) => {
  const record = entry.data
  if (record === undefined) return undefined
  const droppedCount = record.droppedCount ?? 0
  const drop =
    droppedCount > 0
      ? {
          title: `Reflection dropped ${droppedCount} memory ${droppedCount === 1 ? "entry" : "entries"}`,
          why: dropWhy(record.dropReason),
        }
      : undefined
  if (record.outcome !== "merged") {
    return drop === undefined ? undefined : buildNoticeBox({ ...drop, tone: "warning" }, options, theme)
  }
  const spec = reflectionNoticeSpec(record)
  return buildNoticeBox(
    drop === undefined
      ? spec
      : { ...spec, extra: [...(spec.extra ?? []), { text: `${drop.title}: ${drop.why}`, tone: "warning" }] },
    options,
    theme,
  )
}

function dropWhy(reason: string | undefined): string {
  switch (reason) {
    case "frontmatter":
      return "The completion gate found invalid frontmatter."
    case "secret_like_content":
      return "The completion gate flagged secret-like material or an unsupported file type."
    case "mixed":
      return "The completion gate flagged invalid frontmatter and possible secrets or unsupported file types."
    default:
      return "The entries did not pass completion validation."
  }
}

export function registerReflectionCompletionRenderer(api: ReflectionCompletionApi): void {
  api.registerEntryRenderer(REFLECTION_COMPLETION_ENTRY_TYPE, renderReflectionCompletionEntry)
}

function reflectionNoticeSpec(record: ReflectionCompletionEntry): NoticeSpec {
  const recap = record.recap
  const paths = (recap?.changedPaths ?? []).map((path) => normalizeRendererText(path))
  const files = recap?.filesChanged ?? record.filesChanged ?? (paths.length > 0 ? paths.length : undefined)
  const sha = shortSha(recap?.mergedCommitSha ?? record.mergedCommitSha ?? "")
  const stats = joinFields([
    files === undefined || files <= 0 ? undefined : `${files} file${files === 1 ? "" : "s"} changed`,
    sha === undefined ? undefined : `commit ${sha}`,
  ])
  const sources = (recap?.conversationIds ?? record.conversationIds).map((id) => normalizeRendererText(id))
  const detail = joinFields([...paths, sources.length === 0 ? undefined : `from ${sources.join(", ")}`])
  const report = recap?.report
  return {
    title: rememberedTitle("on reflection"),
    tone: "accent",
    why: (report?.status === "available" ? reflectionHeadline(report.text) : undefined) ?? pathsSentence(paths),
    extra: stats.length === 0 ? [] : [{ text: stats, tone: "dim" }],
    ...(detail.length === 0 ? {} : { expandedLine: detail }),
  }
}

/**
 * The report's own summary, cut to its first sentence: the reflection persona writes a numbered
 * "**Summary**:" item first, so that sentence is what the run learned. Emphasis, backtick, heading,
 * and bullet markers are dropped, but a leading number is kept: it reads the same whether it marks
 * a list item or belongs to the text ("2024."), so a report without a summary item keeps its own
 * numbering.
 */
export function reflectionHeadline(text: string): string | undefined {
  const lines = sanitizeReflectionReport(text)
    .split("\n")
    .map(stripMarkdown)
    .filter((line) => line.length > 0)
  const summaryPrefix = /^(?:(?:\d+[.)]|[-*+])\s+)*summary\b\s*[:-]?\s*/iu
  const summaryAt = lines.findIndex((line) => summaryPrefix.test(line))
  const body = summaryAt < 0 ? lines[0] : lines[summaryAt]?.replace(summaryPrefix, "") || lines[summaryAt + 1]
  if (body === undefined || body.length === 0) return undefined
  const prefix = /^(?:\d+\.\s+)*/u.exec(body)?.[0] ?? ""
  const content = body.slice(prefix.length)
  const sentence = /^(.+?[.!?])(?:\s|$)/u.exec(content)?.[1] ?? content
  return normalizeRendererText(prefix + sentence)
}

function stripMarkdown(line: string): string {
  return line
    .trim()
    .replace(/\*\*|__|`/gu, "")
    .replace(/^#+\s*/u, "")
    .replace(/^(?:[-*+]\s+)+/u, "")
    .trim()
}

function pathsSentence(paths: readonly string[]): string {
  if (paths.length === 0) return "Kept what this session taught."
  return `Updated ${paths.length} memory file${paths.length === 1 ? "" : "s"} (${paths.join(", ")}).`
}
