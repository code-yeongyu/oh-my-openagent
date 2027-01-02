import { existsSync } from "node:fs"

import { readAgentEndOutcome } from "../ulw-execute-continuation/agent-end-eligibility"
import { findContinuableBoulderWork } from "../ulw-execute-continuation/boulder-eligibility"
import { BUNSHIN_TS_CELL_HINT } from "../../extension/sdk-root-provisioning"
import type { ComponentContext, OmoSenpiComponent, SenpiExtensionAPI } from "../../extension/types"
import { createUlwLoopFooterStatus, type UlwLoopFooterStatusOptions } from "./footer-status"
import { readUlwLoopStatusInProcess } from "./status-source"
import { createRunCompletionTracker, type PlanSnapshot } from "./run-completion"
import { extractSessionId, resolveUlwLoopSessionScope, ulwLoopScopedGoalsPath } from "./session-scope"

const CONTINUATION_LIMIT = 8
const STALE_STOP_NOTICE =
  "ulw-loop stopped with work left in the plan: the last turn did no work and left the plan's status as it was. Send a message to continue."
const STEERING_REMINDER = [
  "<omo-senpi-ulw-loop>",
  "An active ulw-loop run is present in this working directory.",
  'Before continuing, read it from a JS eval cell through the SDK: const { agentToolkit } = await import(`${env("OMO_AGENT_TOOLKIT_SDK_ROOT")}/sdk.js`); print(await agentToolkit.status()). The session id is bound from the host env, so pass no session id or plan path, call no tool named omo_agent_toolkit, and spawn no CLI.',
  "Use the returned plan plus its structured nextActions, and the existing .omo/ulw-loop ledger, as the source of truth.",
  "Continue the current ulw-loop story with evidence-bound execution; do not start unrelated work until the active run is complete or checkpointed.",
  "</omo-senpi-ulw-loop>",
].join("\n")
const CONTINUATION_PROMPT = [
  "Continue the active ulw-loop run.",
  'In a JS eval cell run: const { agentToolkit } = await import(`${env("OMO_AGENT_TOOLKIT_SDK_ROOT")}/sdk.js`); print(await agentToolkit.status()). Inspect the active incomplete goals and the structured nextActions, and keep working until the run is complete or safely checkpointed.',
].join("\n")

export interface UlwLoopComponentOptions {
  readStatus?: (cwd: string, sessionId: string) => Promise<{ code: number; stdout: string }>
  planExists?: (cwd: string, sessionId: string) => boolean
  footerStatus?: UlwLoopFooterStatusOptions
}

interface InputEventLike {
  text: string
  source?: unknown
  images?: unknown
  streamingBehavior?: unknown
}

interface ActiveStatus {
  raw: string
  active: boolean
  // false marks a probe that never ran because this host could not prove which run it owns.
  sessionScoped?: boolean
  // The plan this status read, for run completion; absent when the session has no readable plan.
  plan?: PlanSnapshot
  // true only when the read positively showed there is no plan (no scoped goals.json, or ULW_LOOP_PLAN_MISSING). A
  // failed or unparseable read leaves both `plan` and this unset: unknown, which run completion must not count.
  noPlan?: boolean
}

type ReadStatus = NonNullable<UlwLoopComponentOptions["readStatus"]>
type PlanLookup = NonNullable<UlwLoopComponentOptions["planExists"]>

export function createUlwLoopComponent(options: UlwLoopComponentOptions = {}): OmoSenpiComponent {
  return {
    name: "ulw-loop",
    async register(pi: SenpiExtensionAPI, ctx: ComponentContext): Promise<void> {
      const readStatus = options.readStatus ?? readUlwLoopStatusInProcess
      const planExists = options.planExists ?? ulwLoopPlanExists
      const footerStatus = createUlwLoopFooterStatus(options.footerStatus)
      const runCompletion = createRunCompletionTracker((runId) => {
        try {
          pi.lifecycle?.markRunCompleted({ runId })
        } catch (error) {
          ctx.logger.warn("omo-senpi ulw-loop run completion not recorded", {
            runId,
            error: error instanceof Error ? error.message : String(error),
          })
        }
      })
      // Every session-scoped status read also feeds run completion, so a plan's stop condition is seen wherever it is read.
      const readSessionStatus = async (eventCtx: unknown): Promise<ActiveStatus | null> => {
        const status = await readActiveStatus(readStatus, planExists, eventCtx, ctx)
        if (status !== null && status.sessionScoped !== false) {
          if (status.plan !== undefined) runCompletion.observe(status.plan)
          else if (status.noPlan === true) runCompletion.observe(undefined)
        }
        return status
      }
      const state = {
        consecutiveContinuations: 0,
        previousStatusRaw: undefined as string | undefined,
        // Whether a tool did work since the last decision.
        worked: false,
        // The stop was told: later wake-ups that do nothing stay silent until the person writes or a turn works.
        stopTold: false,
        // This run's agent_end payload plus the status snapshot taken for it. The continuation
        // decision runs on agent_settled, so nothing is recorded across a user turn.
        pendingRun: undefined as { payload: unknown; status: ActiveStatus; epoch: number } | undefined,
        epoch: 0,
      }

      pi.registerRemovedToolHint?.(
        "omo_agent_toolkit",
        'omo_agent_toolkit was removed. Inside an eval js cell: const { agentToolkit } = await import(`${env("OMO_AGENT_TOOLKIT_SDK_ROOT")}/sdk.js`); print(await agentToolkit.status()). Never spawn the toolkit CLI.',
      )
      pi.registerRemovedToolHint?.("bunshin", BUNSHIN_TS_CELL_HINT)

      pi.on("session_start", async (_payload, eventCtx) => {
        const status = await readSessionStatus(eventCtx)
        footerStatus.sync(eventCtx, status?.active ?? false)
      })

      pi.on("input", async (payload, eventCtx) => {
        if (!isInputEvent(payload)) return { action: "continue" }
        if (!isUserSourcedInput(payload)) return { action: "continue" }

        state.epoch += 1
        state.consecutiveContinuations = 0
        state.previousStatusRaw = undefined
        state.worked = false
        state.stopTold = false
        state.pendingRun = undefined
        if (payload.streamingBehavior === undefined) return { action: "continue" }
        const status = await readSessionStatus(eventCtx)
        footerStatus.sync(eventCtx, status?.active ?? false)
        if (status === null || !status.active) return { action: "continue" }
        return {
          action: "transform",
          text: `${payload.text}\n\n${STEERING_REMINDER}`,
          ...(Array.isArray(payload.images) ? { images: payload.images } : {}),
        }
      })

      // agent_end only records this run: it refreshes the footer for EVERY ended run (a blocked
      // outcome must never leave the `⚡ ultraworking` spinner on screen for a finished run) and
      // hands the outcome to agent_settled. No terminal-outcome gate runs here, because this handler
      // is awaited by the host across the status read during which a late Esc mutates
      // this very payload into a user abort, and because a turn the host is holding for required
      // auto-compaction still reports `willRetry: false` here.
      pi.on("agent_end", async (payload, eventCtx) => {
        if (isAbortedAgentEnd(payload)) state.epoch += 1
        state.pendingRun = undefined
        const epoch = state.epoch
        if (state.consecutiveContinuations >= CONTINUATION_LIMIT) {
          ctx.logger.info("omo-senpi ulw-loop continuation skipped", {
            reason: "continuation-cap-reached",
            count: state.consecutiveContinuations,
          })
          return
        }

        const cwd = cwdFromContext(eventCtx)
        const sessionId = extractSessionId(eventCtx)
        if (sessionId && findContinuableBoulderWork(cwd, sessionId) !== null) {
          ctx.logger.info("omo-senpi ulw-loop continuation skipped", { reason: "boulder-continuation-active" })
          return
        }

        const status = await readSessionStatus(eventCtx)
        footerStatus.sync(eventCtx, status?.active ?? false)
        if (status === null) {
          return
        }
        if (state.epoch !== epoch) {
          ctx.logger.info("omo-senpi ulw-loop continuation skipped", { reason: "stale-epoch" })
          return
        }
        state.pendingRun = { payload, status, epoch }
      })

      // The host emits agent_settled only once no automatic retry, compaction or queued continuation
      // will run (`dist/core/extensions/types.d.ts` AgentSettledEvent), and it keeps mutating the
      // recorded agent_end event until this boundary closes. Deciding here is what makes a mid-probe
      // abort and a compaction-owned turn observable, and no continuation budget or dedupe signature
      // is consumed before the decision is made.
      pi.on("agent_settled", (_payload, eventCtx) => {
        const run = state.pendingRun
        state.pendingRun = undefined
        if (run === undefined) return
        if (state.epoch !== run.epoch) {
          ctx.logger.info("omo-senpi ulw-loop continuation skipped", { reason: "stale-epoch" })
          return
        }

        const outcome = readAgentEndOutcome(run.payload)
        if (outcome.blockedBy !== null) {
          ctx.logger.info("omo-senpi ulw-loop continuation skipped", {
            reason: "terminal-outcome",
            blockedBy: outcome.blockedBy,
            stopReason: outcome.stopReason,
            aborted: outcome.aborted,
            willRetry: outcome.willRetry,
          })
          return
        }
        if (run.status.sessionScoped === false) {
          ctx.logger.info("omo-senpi ulw-loop continuation skipped", { reason: "session-id-unavailable" })
          return
        }
        if (!run.status.active) {
          state.previousStatusRaw = undefined
          ctx.logger.info("omo-senpi ulw-loop continuation skipped", { reason: "inactive" })
          return
        }
        if (state.previousStatusRaw === run.status.raw && !state.worked) {
          ctx.logger.info("omo-senpi ulw-loop continuation skipped", { reason: "stale-status" })
          if (!state.stopTold) notify(eventCtx, STALE_STOP_NOTICE)
          state.stopTold = true
          return
        }

        state.worked = false
        state.stopTold = false
        state.previousStatusRaw = run.status.raw
        state.consecutiveContinuations += 1
        deliverContinuation(pi, ctx)
      })

      pi.on("tool_result", async (payload, eventCtx) => {
        if (didWork(payload)) state.worked = true
        if (!shouldRefreshFooterAfterToolResult(payload)) return
        const status = await readSessionStatus(eventCtx)
        footerStatus.sync(eventCtx, status?.active ?? false)
      })

      pi.on("session_shutdown", () => {
        state.epoch += 1
        state.pendingRun = undefined
        footerStatus.dispose()
      })
    },
  }
}

const ULW_CONTINUATION_INJECTION_KEY = "omo-senpi-ulw-loop-continuation"

// Route the continuation through the idle-injection coordinator when the composition provides one, so
// a task completion and this continuation on the same idle edge collapse to a single wake. The
// continuation only enqueues then requests a DEFERRED flush: a synchronous completion wake on the same
// idle edge drains the shared queue first and carries the continuation with it, so the deferred pass
// no-ops. Falls back to a direct followUp when no coordinator is wired (isolated unit context).
function deliverContinuation(pi: SenpiExtensionAPI, ctx: ComponentContext): void {
  if (ctx.idleCoordinator !== undefined) {
    const accepted = ctx.idleCoordinator.enqueue({
      key: ULW_CONTINUATION_INJECTION_KEY,
      source: "ulw-continuation",
      customType: "omo-senpi:ulw-continuation",
      content: CONTINUATION_PROMPT,
      display: false,
    })
    // Refused = the coordinator retired with the session. The continuation is derived state, not a
    // durable notification: the next turn's agent_end re-derives it. Log rather than drop in silence.
    if (accepted === false) {
      ctx.logger.warn("omo-senpi ulw continuation skipped: idle-injection coordinator retired")
      return
    }
    ctx.idleCoordinator.scheduleFlush()
    return
  }
  pi.sendMessage(
    {
      customType: "omo-senpi:ulw-continuation",
      content: CONTINUATION_PROMPT,
      display: false,
    },
    { triggerTurn: true, deliverAs: "followUp" },
  )
}

// The continuation prompt asks for the plan's status, so an eval cell that only talks to the plan is no work of the turn.
// A plan call that changes something shows in the status itself.
function didWork(value: unknown): boolean {
  if (!isRecord(value)) return false
  if (value["isError"] === true) {
    // Returned task refusals counted as attempts before they carried engine error marks (#18403).
    // Preserve that continuation budget; thrown failures still do not count.
    return returnedTaskAttempt(value["toolName"], value["details"])
  }
  if (value["toolName"] !== "eval") return true
  const code = isRecord(value["input"]) ? value["input"]["code"] : undefined
  if (typeof code !== "string" || !code.includes("agentToolkit")) return true
  const calls = isRecord(value["details"]) ? value["details"]["toolCalls"] : undefined
  return (
    Array.isArray(calls) &&
    calls.some((call) => isRecord(call) && (call["ok"] !== false || returnedTaskAttempt(call["name"], call["details"])))
  )
}

function returnedTaskAttempt(name: unknown, details: unknown): boolean {
  if (!isRecord(details)) return false
  if (name === "task") return details["mode"] === "spawn"
  const kind = details["kind"]
  if (typeof kind !== "string") return false
  if (name === "task_output") return kind === "invalid_arguments"
  if (name === "task_cancel") return ["invalid_arguments", "noop", "not_found"].includes(kind)
  return (
    name === "task_send" &&
    [
      "capacity_deferred",
      "invalid_arguments",
      "not_found",
      "unresponsive",
      "not_continuable",
      "one_shot_agent",
      "shutdown_failed",
      "aborted",
    ].includes(kind)
  )
}

/** For the person at the session; a one-shot run has no one to continue it. */
function notify(eventCtx: unknown, message: string): void {
  const ui = isRecord(eventCtx) && eventCtx["hasUI"] === true ? eventCtx["ui"] : undefined
  if (!isRecord(ui) || typeof ui["notify"] !== "function") return
  Reflect.apply(ui["notify"], ui, [message, "warning"])
}

function ulwLoopPlanExists(cwd: string, sessionId: string): boolean {
  return existsSync(ulwLoopScopedGoalsPath(cwd, sessionId))
}

async function readActiveStatus(
  readStatus: ReadStatus,
  planExists: PlanLookup,
  eventCtx: unknown,
  ctx: ComponentContext,
): Promise<ActiveStatus | null> {
  const cwd = cwdFromContext(eventCtx)
  // Fail closed: without a session identity the toolkit would answer from the unscoped repo-global
  // `.omo/ulw-loop/goals.json`, which every session sharing this cwd can see. Never auto-continue a run
  // this host cannot prove it owns.
  const sessionId = resolveUlwLoopSessionScope(eventCtx)
  if (sessionId === null) return { raw: "", active: false, sessionScoped: false }

  if (!planExists(cwd, sessionId)) return { raw: "", active: false, noPlan: true }

  let result: { code: number; stdout: string }
  try {
    result = await readStatus(cwd, sessionId)
  } catch (error) {
    ctx.logger.warn("omo-senpi ulw-loop status ignored", {
      reason: "read-status-failed",
      error: error instanceof Error ? error.message : String(error),
    })
    return null
  }
  if (result.code !== 0) {
    const errorCode = toolkitErrorCode(result.stdout)
    const details = { reason: "non-zero-exit" as const, code: result.code, errorCode }
    if (errorCode === "ULW_LOOP_PLAN_MISSING") {
      ctx.logger.debug?.("omo-senpi ulw-loop status ignored", details)
      return { raw: result.stdout, active: false, noPlan: true }
    }
    ctx.logger.warn("omo-senpi ulw-loop status ignored", details)
    return { raw: result.stdout, active: false }
  }

  let parsed: unknown
  try {
    parsed = JSON.parse(result.stdout)
  } catch {
    ctx.logger.warn("omo-senpi ulw-loop status ignored", { reason: "malformed-json" })
    return { raw: result.stdout, active: false }
  }

  return { raw: result.stdout, active: statusHasActiveIncompleteRun(parsed), plan: planSnapshot(parsed) }
}

function planSnapshot(value: unknown): PlanSnapshot | undefined {
  if (!isRecord(value) || value["ok"] !== true || !isRecord(value["plan"])) return undefined
  const plan = value["plan"]
  const createdAt = typeof plan["createdAt"] === "string" ? plan["createdAt"] : undefined
  const aggregateComplete =
    isRecord(plan["aggregateCompletion"]) && plan["aggregateCompletion"]["status"] === "complete"
  return { createdAt, aggregateComplete }
}

function toolkitErrorCode(stdout: string): string | undefined {
  try {
    const parsed: unknown = JSON.parse(stdout)
    if (!isRecord(parsed) || !isRecord(parsed["error"])) return undefined
    const code = parsed["error"]["code"]
    return typeof code === "string" ? code : undefined
  } catch {
    return undefined
  }
}

function statusHasActiveIncompleteRun(value: unknown): boolean {
  if (!isRecord(value) || value["ok"] !== true || !isRecord(value["plan"])) return false
  const plan = value["plan"]
  if (isRecord(plan["aggregateCompletion"]) && plan["aggregateCompletion"]["status"] === "complete") return false
  const goals = plan["goals"]
  if (!Array.isArray(goals)) return false
  return goals.some(isIncompleteGoal)
}

function isIncompleteGoal(value: unknown): boolean {
  if (!isRecord(value)) return false
  if (value["steeringStatus"] === "superseded" || value["steeringStatus"] === "blocked") return false
  if (value["status"] !== "pending" && value["status"] !== "in_progress") return false
  const criteria = value["successCriteria"]
  if (!Array.isArray(criteria) || criteria.length === 0) return true
  return criteria.some((criterion) => !isRecord(criterion) || criterion["status"] !== "pass")
}

function isAbortedAgentEnd(value: unknown): boolean {
  return isRecord(value) && value["aborted"] === true
}

function isInputEvent(value: unknown): value is InputEventLike {
  return isRecord(value) && typeof value["text"] === "string"
}

function isUserSourcedInput(value: InputEventLike): boolean {
  return value.source !== "extension"
}

function shouldRefreshFooterAfterToolResult(value: unknown): boolean {
  if (!isRecord(value)) return false
  const toolName = value["toolName"]
  return (
    toolName === "create_goal" ||
    toolName === "update_goal" ||
    toolName === "bash" ||
    toolName === "interactive_bash" ||
    toolName === "eval"
  )
}

function cwdFromContext(value: unknown): string {
  if (isRecord(value) && typeof value["cwd"] === "string") return value["cwd"]
  return process.cwd()
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value)
}
