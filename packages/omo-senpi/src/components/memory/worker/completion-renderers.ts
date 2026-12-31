import { agreementDrop } from "@oh-my-opencode/memory-core"
import type { EntryRenderer } from "@code-yeongyu/senpi"
import { buildNoticeBox, type NoticeSpec } from "@oh-my-opencode/senpi-task/notice-box"
import { normalizeRendererText, stripTerminalControls } from "@oh-my-opencode/senpi-task/renderer-text"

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
  const retained = record.retainedFolder
    ? "Earlier versions and any later saves to them are in " + stripTerminalControls(record.retainedFolder)
    : undefined
  const notice = (spec: NoticeSpec) =>
    buildNoticeBox(
      retained ? { ...spec, extra: [...(spec.extra ?? []), { text: retained, tone: "dim" }] } : spec,
      options,
      theme,
    )
  if (record.notifyDirtyParent)
    return notice({
      title: "Reflection is waiting for your edits.",
      why: "Commit or move your changes in the memory folder so reflection can finish.",
      tone: "accent",
    })
  if (record.reason === "stale_dream" && record.staleDreamCount === 3)
    return notice({
      title: "Your notes changed during tidying. I’ll try again later.",
      why: record.droppedPaths?.includes(agreementDrop.path) ? agreementDrop.reason : "",
      tone: "accent",
    })
  const droppedCount = record.droppedCount ?? 0
  const agreementsOnly = droppedCount === 1 && record.droppedPaths?.includes(agreementDrop.path)
  if (agreementsOnly) {
    if (record.outcome !== "merged") return notice({ title: agreementDrop.reason, why: "", tone: "warning" })
    const spec = reflectionNoticeSpec(record)
    return notice({ ...spec, extra: [...(spec.extra ?? []), { text: agreementDrop.reason, tone: "warning" }] })
  }
  const drop =
    droppedCount > 0
      ? {
          title: `Reflection dropped ${droppedCount} memory ${droppedCount === 1 ? "entry" : "entries"}`,
          why: keptNotes(record) ?? dropWhy(record.dropReason),
        }
      : undefined
  if (record.outcome !== "merged") {
    if (drop) return notice({ ...drop, tone: "warning" })
    return retained
      ? notice({ title: "Your notes changed while memory was being updated.", why: "", tone: "accent" })
      : undefined
  }
  const spec = reflectionNoticeSpec(record)
  return notice(
    drop === undefined
      ? spec
      : { ...spec, extra: [...(spec.extra ?? []), { text: `${drop.title}: ${drop.why}`, tone: "warning" }] },
  )
}

function keptNotes(record: ReflectionCompletionEntry): string | undefined {
  if (record.droppedPaths?.includes(agreementDrop.path)) {
    const other = record.droppedPaths.filter((path) => path !== agreementDrop.path)
    const rest = keptNotes({ ...record, droppedPaths: other, droppedCount: (record.droppedCount ?? 1) - 1 })
    return agreementDrop.reason + " " + (rest ?? dropWhy(record.dropReason))
  }
  if (record.trigger !== "dream" || !record.droppedPaths?.length) return undefined
  const paths = record.droppedPaths.slice(0, 3).map((path) => normalizeRendererText(path))
  const other = (record.droppedCount ?? 0) - paths.length
  return `Kept ${paths.join(", ")}${other > 0 ? ` and ${other} more` : ""} unchanged. To remove text, delete it yourself or ask the agent outside a dream.`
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
 * "**Summary**:" item first, so that sentence is what the run learned. Markdown list, heading and
 * emphasis markers are dropped; a report without a summary item contributes its first prose line.
 */
export function reflectionHeadline(text: string): string | undefined {
  const lines = sanitizeReflectionReport(text)
    .split("\n")
    .map(stripMarkdown)
    .filter((line) => line.length > 0)
  const summaryAt = lines.findIndex((line) => /^summary\b/iu.test(line))
  const body =
    summaryAt < 0 ? lines[0] : lines[summaryAt]?.replace(/^summary\b\s*[:-]?\s*/iu, "") || lines[summaryAt + 1]
  if (body === undefined || body.length === 0) return undefined
  const sentence = /^(.+?[.!?])(?:\s|$)/u.exec(body)?.[1] ?? body
  return normalizeRendererText(sentence)
}

function stripMarkdown(line: string): string {
  return line
    .trim()
    .replace(/^#+\s*/u, "")
    .replace(/^(?:\d+[.)]|[-*+])\s+/u, "")
    .replace(/\*\*|__|`/gu, "")
    .trim()
}

function pathsSentence(paths: readonly string[]): string {
  if (paths.length === 0) return "Kept what this session taught."
  return `Updated ${paths.length} memory file${paths.length === 1 ? "" : "s"} (${paths.join(", ")}).`
}
