import { isJournalWork, type TranscriptEntry } from "../journal"

// A branch switch can leave abandoned messages between the reply and its predecessor on disk.
// Only the final non-reasoning row of the recorded predecessor can be its lead.
export function leadOf(entries: readonly TranscriptEntry[], startIndex: number): { readonly lead?: TranscriptEntry } {
  const reply = entries[startIndex]
  if (reply?.kind !== "user" || !reply.previous_message_id) return {}
  for (let index = startIndex - 1; index >= 0; index -= 1) {
    const entry = entries[index]
    if (entry === undefined) return {}
    if (entry.source_message_id === reply.previous_message_id && entry.kind !== "reasoning")
      return isJournalWork(entry) ? { lead: entry } : {}
  }
  return {}
}
