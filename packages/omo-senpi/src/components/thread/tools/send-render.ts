import { escapeForDisplay } from "@oh-my-opencode/utils/escape-for-display"
import type { ThreadToolResult } from "../contracts"
import type { DeliveryOutcome, DeliveryTarget } from "../gateway/transport"
import { rowCreatedAt, rowFolder } from "../remote/ports"
import { threadLink } from "../thread-link"
import { degradedSummary, failure, sendAddressBook, summary, targetSession } from "./internals"
import type { ThreadHostView, ThreadToolSurfaceOptions } from "./ports"
import { sentThreadLink } from "./send-link"
import { threadRow } from "./thread-row"
import { rowState, threadModel } from "./thread-state"

/** Render delivery facts in the tool contract, including links and handoff target details. */
export function renderSend(
  options: ThreadToolSurfaceOptions,
  current: ThreadHostView,
  target: DeliveryTarget,
  sent: DeliveryOutcome,
  resolvedBy?: "exact_name" | "fuzzy",
): ThreadToolResult {
  if (sent.kind === "error") return { kind: "error", error: sent.error }
  if ("device" in sent) {
    // The relay leg answers with the same delivery facts as the local one (#13014, #13036); it knows no endpoint on that device.
    const facts = {
      ...(sent.outcome === undefined ? {} : { outcome: sent.outcome }),
      ...(sent.delivery_id === undefined ? {} : { delivery_id: sent.delivery_id }),
      ...(sent.effective_mode === undefined ? {} : { effective_mode: sent.effective_mode }),
      device: sent.device,
    }
    const row = target.kind === "remote" ? target.row : undefined
    // #13304: another device's title and project are printed escaped.
    if (resolvedBy === undefined || row === undefined)
      return {
        kind: "ok",
        thread: sent.thread_id,
        link: sentThreadLink(sent.thread_id, undefined, target),
        delivery: sent.delivery,
        deduplicated: sent.deduplicated,
        ...facts,
      }
    const seen = new Date(row.updated_ms).toISOString()
    return {
      kind: "ok",
      ...threadRow({
        thread_id: sent.thread_id,
        name: escapeForDisplay(row.title),
        status: "live",
        state: rowState(row),
        ...threadModel(row.model),
        cwd: escapeForDisplay(rowFolder(row)),
        created_at: rowCreatedAt(row),
        updated_at: seen,
        device: row.device,
        link: threadLink(sent.thread_id, escapeForDisplay(row.title)),
      }),
      resolved_by: resolvedBy,
      delivery: sent.delivery,
      deduplicated: sent.deduplicated,
      ...facts,
    } as ThreadToolResult
  }
  const threadId = sent.thread_id
  const facts = {
    ...(sent.outcome === undefined ? {} : { outcome: sent.outcome }),
    delivery_id: sent.delivery_id,
    effective_mode: sent.effective_mode,
    ...(sent.collapsed === true ? { collapsed: true as const } : {}),
  }
  if (resolvedBy === undefined) {
    return {
      kind: "ok",
      thread: threadId,
      link: sentThreadLink(threadId, current, target),
      delivery: sent.delivery,
      message_seq: sent.message_seq,
      deduplicated: sent.deduplicated,
      ...facts,
    }
  }
  const session = targetSession(current, threadId)
  const entry = sendAddressBook(options, current, threadId, true).find((candidate) => candidate.thread_id === threadId)
  const thread =
    session !== undefined ? summary(session, entry) : entry !== undefined ? degradedSummary(entry) : undefined
  if (thread === undefined)
    return failure(
      "not_found",
      `Thread ${threadId} is not in the address book.`,
      "Call thread_list (tool.thread_list() in an eval cell) and retry.",
    )
  return {
    kind: "ok",
    ...threadRow(thread),
    resolved_by: resolvedBy,
    delivery: sent.delivery,
    message_seq: sent.message_seq,
    deduplicated: sent.deduplicated,
    ...facts,
  }
}
