import { diagnoseEngine, type LaunchOptions, liftStopBeforeSession } from "@oh-my-opencode/omo-computer-sdk"
import type { ComputerSettings } from "@oh-my-opencode/senpi-desktop-tool/registration"

import type { ComponentLogger } from "../../extension/types"
import type { handOverConsent } from "./consent-file"
import { EngineConsent } from "./engine-consent"
import type { startEngine } from "./engine-launch"
import type { ComputerRules } from "./permission-rules"

/** What an engine does that is started for one thing alone. It opens no session, and is gone when it has answered. */
export const BRIEF_ENGINE = { diagnose: diagnoseEngine, liftStop: liftStopBeforeSession }

export interface BriefEngineHost {
  readonly settings: ComputerSettings
  /** The user's rules as they are: no answer of theirs counts for such an engine. */
  readonly rules: () => ComputerRules
  readonly log: Pick<ComponentLogger, "warn">
  readonly handOver: typeof handOverConsent
  readonly startAt: typeof startEngine
}

/** Starts the engine a call would start, but nobody waits for a download here. Nothing of it is left. */
export async function withBriefEngine<T>(
  { settings, rules, log, handOver, startAt }: BriefEngineHost,
  signal: AbortSignal,
  use: (options: Pick<LaunchOptions, "command" | "env" | "signal">) => Promise<T>,
): Promise<T> {
  const { enabled, stopHotkey, enginePath } = settings
  const consent = await EngineConsent.handOver(
    { settings: { enabled, stopHotkey }, permissions: rules() },
    handOver,
    log,
  )
  try {
    const found = { signal, env: consent.env, onlyInstalled: true }
    return await startAt(enginePath, found, (engine) => use({ ...engine, signal }))
  } finally {
    await consent.remove()
  }
}
