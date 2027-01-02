import {
  probeLegacyAutoRunReceipt,
  probeReflectionIntegration,
  type ReflectionWorktree,
} from "@oh-my-opencode/memory-core"
import type { ReservationRunLedger } from "./reservation-run-ledger"

// Publication recovery has already run under the writer lock. Never start a new merge here.
/** Why a run was dropped: its kind of background work is switched off. */
export function disabledReason(trigger: ReservationRunLedger["trigger"]): string {
  return trigger === "dream" ? "stale_dream" : "reflection_off"
}

export async function checkDisabledRun(worktree: ReflectionWorktree, ledger: ReservationRunLedger) {
  const { runId, validatedTipSha } = ledger
  if (!validatedTipSha) return probeLegacyAutoRunReceipt(worktree, runId)
  const absent = { status: "not_integrated" } as const
  if (validatedTipSha === ledger.baseSha) return absent
  const landed = await probeReflectionIntegration(worktree, { mode: "auto", runId, validatedTipSha })
  if (landed.status === "integrated") return landed
  // Later edits can dirty the checkout even though HEAD includes this run.
  const head = await worktree.parent.head()
  if (!head) return absent
  const result = await worktree.exec.run(["merge-base", "--is-ancestor", validatedTipSha, head], {
    cwd: worktree.parent.dir,
    timeoutMs: 30000,
  })
  if (result.code === 1) return absent
  if (result.code !== 0) throw new Error(result.stderr)
  return { status: "integrated", evidence: "ancestry", integrationSha: head } as const
}
