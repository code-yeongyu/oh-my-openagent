// Sidecar entry for the claim-receipt verdicts, bundled as extensions/omo-claim-receipt.js and imported through
// `#omo-claim-receipt-runtime` on the first finished answer (see runtime-loader.ts). The entry bundle keeps the
// hooks, the per-session state and the record/nudge shapes; the claim classifier, the evidence timeline and the
// matcher live here, outside the entry bundle's byte budget.

import { readFileSync } from "node:fs"
import { dirname, join } from "node:path"

import { classifyClaims } from "./classify"
// The github-cli-reminder component shares this sidecar for the same shell parser, outside the entry budget.
export { toolCallRunsGh } from "../github-cli-reminder/detect"
import { buildTimeline, contentText } from "./evidence"
import type { ProjectScripts } from "./invocations"
import { type ClaimVerdict, isFlagged, matchClaims } from "./match"

export interface AnswerVerdicts {
  readonly verdicts: ClaimVerdict[]
  readonly flagged: ClaimVerdict[]
}

/**
 * Whether the nearest package.json at or above the session's cwd defines a `check` script, which a plain `bun check`
 * runs instead of the type checker (#11782). No readable manifest means no script.
 */
function projectScripts(cwd: string): ProjectScripts {
  for (let dir = cwd; ; dir = dirname(dir)) {
    let text: string | undefined
    try {
      text = readFileSync(join(dir, "package.json"), "utf8")
    } catch {
      if (dirname(dir) === dir) return { hasCheckScript: false }
      continue
    }
    try {
      const scripts: unknown = (JSON.parse(text) as { scripts?: unknown }).scripts
      return { hasCheckScript: typeof (scripts as Record<string, unknown> | undefined)?.["check"] === "string" }
    } catch {
      return { hasCheckScript: false }
    }
  }
}

export function evaluateAnswer(
  branch: readonly unknown[],
  answerAt: number,
  content: unknown,
  cwd: string,
): AnswerVerdicts | undefined {
  const claims = classifyClaims(contentText(content))
  if (claims.length === 0) return undefined
  const verdicts = matchClaims(buildTimeline(branch, projectScripts(cwd)), claims, answerAt)
  return { verdicts, flagged: verdicts.filter(isFlagged) }
}
