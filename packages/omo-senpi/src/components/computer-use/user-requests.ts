import { join } from "node:path"
import type { ChildEngine, StopLift } from "@oh-my-opencode/omo-computer-sdk"
import type { ComputerHostContext } from "@oh-my-opencode/senpi-desktop-tool/registration"
import { userHomeDir } from "@oh-my-opencode/utils/home-directory"

import { resolveAgentHome } from "../agent-home/resolve-agent-home"
import { type BRIEF_ENGINE, type BriefEngineHost, withBriefEngine } from "./brief-engine"
import { confirmOf } from "./confirm-question"
import { type ComputerDiagnosis, diagnosisOf } from "./diagnosis"
import { ANSWER_WITHIN_MS, askEngine } from "./engine-diagnosis"

interface UserRequestsHost extends BriefEngineHost {
  readonly brief: typeof BRIEF_ENGINE
  readonly running: () => ChildEngine | undefined
  readonly context: () => ComputerHostContext | undefined
  /** Ends every answer of the run, and resolves when the engine knows. */
  readonly takeBack: () => Promise<void>
}

/** What the user asks of the computer beside the agent's calls: what is missing, and their stop back. */
export class UserRequests {
  readonly #host: UserRequestsHost
  /** A stop key was pressed on this computer. The mark of it outlives the engine. */
  #isStopLeft = false

  constructor(host: UserRequestsHost) {
    this.#host = host
  }

  stopKeyWasPressed(): void {
    this.#isStopLeft = true
  }

  /** What computer use lacks here. The rules are taken as they are: nobody is asked, and no answer counts for it. */
  async diagnose(signal: AbortSignal): Promise<ComputerDiagnosis> {
    const { rules, running, context, brief } = this.#host
    const answer = await askEngine(signal, running(), (limit) => withBriefEngine(this.#host, limit, brief.diagnose))
    if ("facts" in answer && answer.facts.isStopped) this.stopKeyWasPressed()
    const agentHome = resolveAgentHome({ env: process.env, homeDir: userHomeDir() })
    const settingsFile = join(agentHome, "settings.json")
    return diagnosisOf({ rules: rules(), canAsk: confirmOf(context()) !== undefined, settingsFile }, answer)
  }

  /** Takes back the stop of the stop key. Without an engine one is started only for a stop this session has met. */
  async liftStop(limit: AbortSignal = AbortSignal.timeout(ANSWER_WITHIN_MS)): Promise<StopLift> {
    const { running, takeBack, brief } = this.#host
    const engine = running()
    let lift: StopLift = "none"
    if (engine !== undefined) {
      try {
        lift = await engine.liftStop(takeBack, limit)
      } catch (error) {
        // A call that runs on this long was not stopped.
        if (limit.aborted && !this.#isStopLeft) return "none"
        throw error
      }
    } else if (this.#isStopLeft) {
      await takeBack()
      lift = await withBriefEngine(this.#host, limit, brief.liftStop)
    }
    if (lift !== "stands") this.#isStopLeft = false
    return lift
  }
}
