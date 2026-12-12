import { loadOmoConfig, resolveEvidenceRetentionDays } from "@oh-my-opencode/omo-config-core"

import { sweepExpiredEvidence } from "../../../../omo-codex/plugin/components/ulw-loop/src/evidence-retention.js"
import { deferUntilAfterFirstPaint } from "../../extension/startup-deferral"
import type { ComponentContext, OmoSenpiComponent, SenpiExtensionAPI } from "../../extension/types"

export interface EvidenceRetentionComponentOptions {
  readonly loadRetentionDays?: (cwd: string) => number
  readonly now?: () => number
}

// The plain load, not loadSenpiOmoConfig: its model-reference diagnostics say nothing about this setting and must
// not stop the sweep. Any load failure throws, and the sweep is skipped.
function defaultLoadRetentionDays(cwd: string): number {
  return resolveEvidenceRetentionDays(loadOmoConfig({ cwd, harness: "senpi" }))
}

export function createEvidenceRetentionComponent(options: EvidenceRetentionComponentOptions = {}): OmoSenpiComponent {
  const loadRetentionDays = options.loadRetentionDays ?? defaultLoadRetentionDays
  const now = options.now ?? Date.now
  return {
    name: "evidence-retention",
    register(pi: SenpiExtensionAPI, ctx: ComponentContext): void {
      pi.on("session_start", (_payload: unknown, eventCtx: unknown): void => {
        const cwd = cwdFromContext(eventCtx)
        deferUntilAfterFirstPaint(ctx, "evidence retention", () => sweep(cwd, ctx))
      })
    },
  }

  function sweep(cwd: string, ctx: ComponentContext): void {
    let retentionDays: number
    try {
      retentionDays = loadRetentionDays(cwd)
    } catch (error) {
      ctx.logger.warn("omo-senpi evidence retention skipped: configuration unreadable", {
        cwd,
        error: error instanceof Error ? error.message : String(error),
      })
      return
    }
    const { removed, failed } = sweepExpiredEvidence(cwd, { retentionDays, now: now() })
    if (removed.length > 0) {
      ctx.logger.info("omo-senpi evidence retention removed expired folders", { retentionDays, removed })
    }
    if (failed.length > 0) ctx.logger.warn("omo-senpi evidence retention could not remove folders", { failed })
  }
}

function cwdFromContext(value: unknown): string {
  if (typeof value === "object" && value !== null && "cwd" in value && typeof value.cwd === "string") return value.cwd
  return process.cwd()
}
