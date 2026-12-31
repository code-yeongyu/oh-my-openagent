import { hasAgentMarker, type MemoryIdentityPaths } from "@oh-my-opencode/memory-core"
import { dreamBudget } from "@oh-my-opencode/memory-core/completion-links"
import type { MemoryExtensionAPI } from "./capabilities"
import { DREAM_BUDGET_ENTRY_TYPE } from "./dream-budget-notice"
import { textOf } from "./recall-session-read"
import { branchEntryCount, isRecord } from "./wiring-context"

// These start a turn of their own. Other custom entries, such as a recalled note, only accompany one.
const DELIVERIES = new Set(["held-input", "session-resumed", "session_control_delivery", "session-notice"])

function personStartedTurn(branch: unknown): boolean {
  if (!Array.isArray(branch)) return false
  for (let i = branch.length - 1; i >= 0; i--) {
    const entry: unknown = branch[i]
    if (!isRecord(entry)) return false
    const message = entry.type === "message" ? entry.message : entry
    if (!isRecord(message)) return false
    if (typeof message.customType === "string" && DELIVERIES.has(message.customType)) return false
    if (entry.type !== "message" || message.role !== "user") continue
    if (entry.inputAttribution !== "user") return false
    const text = "inputText" in entry ? entry.inputText : textOf(message.content)
    return typeof text === "string" && !hasAgentMarker(text)
  }
  return false
}

export async function deliverDreamBudgetNotice(
  pi: MemoryExtensionAPI,
  eventCtx: unknown,
  paths: MemoryIdentityPaths,
  current: () => boolean,
): Promise<void> {
  if (!isRecord(eventCtx) || !isRecord(eventCtx.sessionManager)) return
  const manager = eventCtx.sessionManager
  if (typeof manager.getBranch !== "function") return
  const activeLeaf = (): unknown => (typeof manager.getLeafId === "function" ? manager.getLeafId() : undefined)
  const leaf = activeLeaf()
  if (typeof leaf !== "string" || !leaf) return
  const branch: unknown = await manager.getBranch(leaf, { withoutImages: true })
  if (!personStartedTurn(branch)) return

  await dreamBudget.deliverDreamBudgetMiss(paths, (miss) => {
    const before = branchEntryCount(eventCtx)
    if (!current() || activeLeaf() !== leaf) return false
    pi.appendEntry(DREAM_BUDGET_ENTRY_TYPE, miss)
    if (branchEntryCount(eventCtx) <= before) throw new Error("Dream notice was not appended")
    return true
  })
}
