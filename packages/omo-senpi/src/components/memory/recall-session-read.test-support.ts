// Full-branch readers kept as the differential oracle for the incremental session window.
import {
  assistantTurn,
  judgeTurn,
  RECALL_TEXT_WINDOW,
  userText,
  type RecallTranscriptTurn,
} from "./recall-session-read"

/**
 * The judge's window over a full branch, oldest first: both roles, memory-owned hidden channels
 * excluded for the same reason the planner excludes them - a previous hint is not conversation.
 */
export function judgeTranscript(entries: readonly unknown[]): RecallTranscriptTurn[] {
  const turns: RecallTranscriptTurn[] = []
  for (let index = entries.length - 1; index >= 0 && turns.length < RECALL_TEXT_WINDOW; index -= 1) {
    const turn = judgeTurn(entries[index])
    if (turn !== undefined) turns.push(turn)
  }
  return turns.reverse()
}

/** The newest assistant text over a full branch, trimmed; undefined when there is no exposed assistant turn. */
export function newestAssistant(
  entries: readonly unknown[],
): { readonly index: number; readonly text: string } | undefined {
  for (let index = entries.length - 1; index >= 0; index -= 1) {
    const text = assistantTurn(entries[index])
    if (text !== undefined) return { index, text }
  }
  return undefined
}

/**
 * Newest-first USER texts over a full branch. Memory-owned hidden custom messages are skipped: senpi
 * persists an injected recall block as a `custom_message` branch entry, so an unfiltered window
 * would rediscover the previous hint instead of the live conversation.
 */
export function userTexts(entries: readonly unknown[]): string[] {
  const texts: string[] = []
  for (let index = entries.length - 1; index >= 0 && texts.length < RECALL_TEXT_WINDOW; index -= 1) {
    const text = userText(entries[index])
    if (text !== undefined) texts.push(text)
  }
  return texts
}
