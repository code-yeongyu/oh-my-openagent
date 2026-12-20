import type { Handoff, SwarmNode } from "./types"

/**
 * Capy messaging topology, enforced in code:
 * - Inside a subagent tree, reporting is vertical only: a subagent
 *   may send to its parent; sibling sends are rejected by the runtime.
 * - Across root crew threads, lateral peer handoffs are allowed,
 *   including one-way `no_reply` handoffs that open no reply turn.
 * - Captains may message peer Captains directly across swarms.
 * - A subagent may never address another tree directly; it routes
 *   up through its crew root / Captain.
 */
export type SendVerdict =
  | { readonly allowed: true; readonly handoff: Handoff }
  | { readonly allowed: false; readonly reason: string }

export function evaluateSend(args: {
  readonly from: SwarmNode
  readonly to: SwarmNode
  readonly body: string
  readonly noReply?: boolean
  readonly now?: string
}): SendVerdict {
  const { from, to } = args
  const noReply = args.noReply ?? false
  const handoff: Handoff = { from: from.id, to: to.id, body: args.body, noReply, at: args.now ?? new Date().toISOString() }

  if (from.tier === "captain" && to.tier === "captain") return { allowed: true, handoff }
  if (to.tier === "captain" && from.tier !== "captain") return { allowed: true, handoff }
  if (from.tier === "captain") return { allowed: true, handoff }

  if (from.tier === "subagent") {
    if (to.id === from.parentId) return { allowed: true, handoff }
    if (to.treeId === from.treeId) {
      return { allowed: false, reason: `sibling subagent send rejected: ${from.id} -> ${to.id} must report vertically to its parent` }
    }
    return { allowed: false, reason: `cross-tree subagent send rejected: ${from.id} -> ${to.id} must route through its crew root or Captain` }
  }

  if (from.tier === "crew" && to.tier === "crew") return { allowed: true, handoff }
  if (from.tier === "crew" && to.tier === "subagent" && to.treeId === from.treeId) return { allowed: true, handoff }
  if (from.tier === "crew" && to.tier === "subagent") {
    return { allowed: false, reason: `crew send into a foreign subagent tree rejected: ${from.id} -> ${to.id}` }
  }

  return { allowed: false, reason: `send rejected: ${from.id} (${from.tier}) -> ${to.id} (${to.tier})` }
}

/** no_reply handoffs open no reply turn and create no pending wake. */
export function opensReplyTurn(handoff: Handoff): boolean {
  return !handoff.noReply
}
