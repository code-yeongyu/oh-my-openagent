import { once } from "node:events"
import { join } from "node:path"

import {
  cancelled,
  type ChildEngine,
  diagnoseEngine,
  InputLatch,
  launchEngine,
  NOT_SENT,
} from "@oh-my-opencode/omo-computer-sdk"
import { callNeeds, createComputerTools, failedReceipt, isDiagnosis } from "@oh-my-opencode/omo-computer-tool"
import { type ComputerModel, usesCoordinateSafeImageSizing } from "@oh-my-opencode/senpi-desktop-tool"
import type { ComputerHostContext, ComputerSettings } from "@oh-my-opencode/senpi-desktop-tool/registration"
import { userHomeDir } from "@oh-my-opencode/utils/home-directory"

import type { ComponentLogger } from "../../extension/types"
import { resolveAgentHome } from "../agent-home/resolve-agent-home"
import { askUser, confirmOf, type UserQuestion } from "./confirm-question"
import { type ConsentDecisions, handOverConsent } from "./consent-file"
import { CONTROL_CONFIRM_TIMEOUT_MS } from "./control-confirm"
import { type CellLifetimes, DesktopUsers } from "./desktop-users"
import { type ComputerDiagnosis, diagnosisOf } from "./diagnosis"
import { EngineConsent } from "./engine-consent"
import { askEngine } from "./engine-diagnosis"
import { launchOptions, startEngine } from "./engine-launch"
import { ForegroundApproval } from "./foreground-approval"
import { computerRules, type PermissionSource } from "./permission-rules"
import { RunApprovals } from "./run-approvals"
import type { Stop } from "./run-question"
import { watchForStop } from "./stop-watch"
import { type CallReceipt, explained, RefusalNotices, stopOf, tookScreenBack } from "./user-stop"

/** What one binding call may return, less the bridge's own envelope: it refuses more, and the receipt with it. */
const MAX_RESULT_BYTES = 1024 * 1024 - 4096

/** The largest frame in whose pixels a model still aims well when a provider scales what it is shown. */
const COORDINATE_SAFE = { maxWidth: 1280, maxHeight: 896 } as const

/** How large a frame the model may be shown: the user's caps, and tighter ones for a model that needs them. */
function captureCaps(settings: ComputerSettings, model: ComputerModel | undefined) {
  const { maxWidth, maxHeight, screenshotMaxBytes: maxBytes } = settings
  if (!usesCoordinateSafeImageSizing(model)) return { maxWidth, maxHeight, maxBytes }
  return {
    maxWidth: Math.min(maxWidth, COORDINATE_SAFE.maxWidth),
    maxHeight: Math.min(maxHeight, COORDINATE_SAFE.maxHeight),
    maxBytes,
  }
}

interface EvalSession {
  readonly engine: ChildEngine
  readonly consent: EngineConsent
  readonly tools: ReturnType<typeof createComputerTools>
}

/** Whether the call may have left a lease behind: it says so, or it failed and cannot rule it out. */
function mayUseForeground(receipt: CallReceipt): boolean {
  if ("failure" in receipt) return true
  // A picture is a read, and carries no reports.
  return "reports" in receipt && receipt.reports.some(({ route }) => route === "foreground_hid")
}

/** What the computer needs of its Senpi session. */
export interface EvalHost {
  /** The model of the session now. The user can change it between two calls. */
  readonly model: () => ComputerModel | undefined
  /** Gets what the user has to know when no call is left to answer. */
  readonly warnUser: (message: string) => void
  readonly log: Pick<ComponentLogger, "warn">
  /** The user's permission rules. They are read again before every call. */
  readonly permissions: PermissionSource
  /** The session's own context, for a question to the user. There is none before it starts and after it ends. */
  readonly context: () => ComputerHostContext | undefined
}

/**
 * The computer of one Senpi session: at most one engine process, started by the first call that needs it. A call that
 * is cancelled while it starts the engine takes the process with it.
 */
export function createComputerEvalRuntime(
  settings: ComputerSettings,
  { model, warnUser, log, permissions, context }: EvalHost,
  launch: typeof launchEngine = launchEngine,
  handOver: typeof handOverConsent = handOverConsent,
  probe: typeof diagnoseEngine = diagnoseEngine,
  startAt: typeof startEngine = startEngine,
) {
  let current: EvalSession | undefined
  let starting: Promise<EvalSession> | undefined
  /** Ends what runs when the work it belongs to is over. */
  let work = new AbortController()
  // An engine that died with its answer is replaced; what has to be observed first is not.
  const latch = new InputLatch()
  const users = new DesktopUsers(() => void release())

  function cancelRunning(why: string): void {
    work.abort(new Error(why))
    work = new AbortController()
  }

  /** The one way the foreground is given up. The engine makes one release of all that come together. */
  async function release(): Promise<void> {
    users.clear()
    screen.end()
    await current?.engine.releaseDesktop()
  }

  /** An engine that is gone says so to the call that needs it. */
  async function isStopKeyPressed(): Promise<boolean> {
    return (await current?.engine.isStopped().catch(() => false)) ?? false
  }

  /** Without a screen, an answer or in time it is a no. The stop key closes the question, or keeps it from opening. */
  async function ask(question: UserQuestion, signal: AbortSignal): Promise<boolean> {
    const confirm = confirmOf(context())
    if (confirm === undefined) return false
    if (await isStopKeyPressed()) {
      stopAll("stop_key")
      return false
    }
    const open = new AbortController()
    void watchForStop(isStopKeyPressed, () => stopAll("stop_key"), AbortSignal.any([open.signal, signal]))
    const isYes = await askUser(confirm, question, { signal, timeoutMs: CONTROL_CONFIRM_TIMEOUT_MS })
    open.abort()
    return isYes
  }

  /** The user stopped the agent: every answer is gone and nothing asks before they write. */
  function stopAll(why: Stop): void {
    approvals.stop(why)
    dropScreen()
    screen.stop(why)
    void tellEngine()
  }

  /** The kernels that used the screen still count: what they left goes back as well when they end. */
  function dropScreen(): void {
    const wasGiven = screen.isGiven
    screen.end()
    if (wasGiven) void current?.engine.releaseDesktop()
  }

  const approvals = new RunApprovals(() => computerRules(permissions), ask, {
    ruleChanged: () => {
      void tellEngine()
      dropScreen()
    },
    cutShort: () => {
      if (approvals.isAsking || screen.isAsking) return stopAll("user_stopped")
      approvals.end()
      void tellEngine()
      dropScreen()
    },
  })
  const screen = new ForegroundApproval(ask)
  const notices = new RefusalNotices(warnUser)

  /** The answer to a call, once the user knows what only they can change about it. */
  function answered(receipt: CallReceipt): CallReceipt {
    notices.see(receipt)
    return explained(receipt)
  }

  function decisions(): ConsentDecisions {
    const { enabled, stopHotkey } = settings
    return { settings: { enabled, stopHotkey }, permissions: approvals.permissions() }
  }

  /** An engine that would go on under what the user took back is ended, and the call that needs it is refused. */
  async function tellEngine(): Promise<void> {
    const told = current
    if (told === undefined || (await told.consent.follow(decisions()))) return
    await told.engine.close()
  }

  async function start(signal: AbortSignal): Promise<EvalSession> {
    // The engine is told the user's decisions and which helpers are its own.
    const consent = await EngineConsent.handOver(decisions(), handOver, log)
    const options = launchOptions(settings, signal, warnUser)
    const engine = await startAt(settings.enginePath, { signal, env: consent.env }, (engine) =>
      launch({ ...options, ...engine }),
    ).catch(async (error: unknown) => {
      await consent.remove()
      throw error
    })
    const tools = createComputerTools(engine, {
      maxResultBytes: MAX_RESULT_BYTES,
      latch,
      captureCaps: () => captureCaps(settings, model()),
    })
    const session = { engine, consent, tools }
    current = session
    void engine.exited.then(() => {
      if (current === session) current = undefined
      return consent.remove()
    })
    return session
  }

  async function session(signal: AbortSignal): Promise<EvalSession> {
    while (current === undefined) {
      if (signal.aborted) throw cancelled(signal, NOT_SENT)
      if (starting === undefined) {
        starting = start(signal).finally(() => {
          starting = undefined
        })
        return starting
      }
      // Another call owns this start. When it is given up, this one starts its own, unless it was given up as well.
      await Promise.race([starting.catch(() => undefined), once(signal, "abort")])
    }
    return current
  }

  /** What computer use lacks here. The rules are taken as they are: nobody is asked, and no answer counts for it. */
  async function diagnose(signal: AbortSignal): Promise<ComputerDiagnosis> {
    const rules = computerRules(permissions)
    const { enabled, stopHotkey } = settings
    const answer = await askEngine(signal, current?.engine, async (limit) => {
      const consent = await EngineConsent.handOver(
        { settings: { enabled, stopHotkey }, permissions: rules },
        handOver,
        log,
      )
      try {
        // The same engine as a call would start, but nobody waits for a download to read what is missing.
        const found = { signal: limit, env: consent.env, onlyInstalled: true }
        return await startAt(settings.enginePath, found, (engine) => probe({ ...engine, signal: limit }))
      } finally {
        await consent.remove()
      }
    })
    const agentHome = resolveAgentHome({ env: process.env, homeDir: userHomeDir() })
    const settingsFile = join(agentHome, "settings.json")
    return diagnosisOf({ rules, canAsk: confirmOf(context()) !== undefined, settingsFile }, answer)
  }

  return {
    diagnose,
    /** Always answers with a receipt; what a kernel error would lose is in it. */
    async dispatch(toolCallId: string, input: unknown, cell: AbortSignal, lifetimes: CellLifetimes): Promise<unknown> {
      const signal = AbortSignal.any([cell, work.signal])
      try {
        if (isDiagnosis(input))
          return { value: await diagnose(signal), toolCallId, stop: null, reports: [], auditIds: [] }
      } catch (error) {
        return failedReceipt(error)
      }
      approvals.watch(lifetimes)
      const ended = users.begin(lifetimes)
      let usedForeground = false
      try {
        // A rule the user took back also ends what an earlier call left, whatever becomes of this one.
        await tellEngine()
        const needs = callNeeds(input)
        await approvals.admit(needs.tier, signal)
        const { engine, tools } = await session(signal)
        await tellEngine()
        if (needs.foreground) await screen.take(engine, signal)
        usedForeground = true
        const receipt = await tools.dispatch(toolCallId, input, signal)
        usedForeground = mayUseForeground(receipt)
        const stop = stopOf(receipt)
        if (stop !== undefined) stopAll(stop)
        else if (needs.foreground && tookScreenBack(receipt)) screen.stop("user_stopped")
        return answered(receipt)
      } catch (error) {
        return answered(failedReceipt(error))
      } finally {
        ended(usedForeground)
      }
    },
    contextCompacted: () => current?.tools.contextCompacted(),
    /** The user wrote: what they stopped earlier may be asked for again. An engine that starts later knows no stop. */
    async userMessage(): Promise<void> {
      approvals.reopen()
      screen.reopen()
      notices.userWrote()
      await current?.engine.userMessage().catch((error: unknown) => {
        log.warn("Computer use could not pass on the user's message. An earlier stop stays in force.", error)
      })
    },
    /**
     * The run is over, or the user changed what it may do: its app handles are refused from now on, and the user gets
     * the desktop back. The release has to wait for the call that runs, in whichever kernel, so that one is cancelled:
     * the wait is then at most the engine's bound for a cancel and the same again for the release.
     */
    async endWork(): Promise<void> {
      cancelRunning("The run is over")
      approvals.end()
      notices.runEnded()
      current?.tools.dropApps()
      await Promise.all([tellEngine(), release()])
    },
    enginePid: () => current?.engine.pid,
    /** Cancels what runs, then ends the engine. The next call starts another. */
    async close(): Promise<void> {
      cancelRunning("Computer use was turned off")
      for (const answers of [approvals, screen]) {
        answers.end()
        answers.reopen()
      }
      await starting?.catch(() => undefined)
      users.clear()
      // The engine gives the desktop back before it exits, and its exit says when it could not.
      const last = current
      await last?.engine.close()
      await last?.consent.remove()
    },
  }
}

export type ComputerEvalRuntime = ReturnType<typeof createComputerEvalRuntime>
