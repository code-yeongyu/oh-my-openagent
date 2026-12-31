import type { ExtensionContext, SessionStartEvent } from "@code-yeongyu/senpi"
import { resolveAgentDirOnly } from "@oh-my-opencode/omo-config-core"
import { join } from "node:path"

import type { ComponentContext, OmoSenpiComponent, SenpiExtensionAPI } from "../../extension/types"
import { getBuiltinSkillsRoot, getOmoNativeStateDir } from "../telemetry/product-identity"
import { readDisabledSkills, resolveBundledSkillProvenance } from "../bundled-skills/contributed-skill"
import { readAgentEndOutcome } from "../ulw-execute-continuation/agent-end-eligibility"
import { loadOnboardingScanRuntime } from "./scan-runtime-loader"
import type { OnboardingScanEnvironment } from "./scan-runtime"
import { registerSessionHistoryRpc } from "./session-history-rpc"
import { createOnboardingSessionHistoryTool } from "./session-history-tool"
import type { ClaimOwnerSeams } from "./claim-owner"
import {
  claimOnboarding,
  completeOnboarding,
  isOnboardingComplete,
  isOnboardingCompletionRecorded,
  releaseOnboarding,
  resetOnboarding,
} from "./state"
import { registerOnboardingStateRpc } from "./state-rpc"
import type { OnboardingUnderstandingSeams } from "./understand-start"
import { createOnboardingMemoryTools, type TuiOnboardingScan } from "./tui-memory-tools"

export interface OnboardingComponentDependencies {
  claimOnboarding(stateDir: string, claimOwnerSeams?: ClaimOwnerSeams): boolean | Promise<boolean>
  isOnboardingComplete(stateDir: string): boolean
  /**
   * Read-only: whether `claimOnboarding` would take the claim now (a dead owner's claim is taken over).
   * A preview asks this instead of claiming; omitted, it is `!isOnboardingComplete` (the plain claim's rule).
   */
  isOnboardingClaimable?(stateDir: string, claimOwnerSeams?: ClaimOwnerSeams): boolean | Promise<boolean>
  releaseOnboarding(stateDir: string): void
  /** Records a finished onboarding; omitted, a finished TUI turn records nothing (test fakes). */
  completeOnboarding?(stateDir: string): void
  /** Clears claim and completion for `omo.onboarding.state.reset`; defaults to `state.ts`. */
  resetOnboarding?(stateDir: string): void
  /** Where the migration inventory's scan reads; defaults to what `omo setup` reads. */
  readonly scanEnvironment?: () => OnboardingScanEnvironment
  /** The whole inventory source; defaults to the shared scan runtime `omo setup` uses. */
  readonly migrationFacts?: () => Promise<string | undefined>
  /** The whole scan; defaults to the shared onboarding scan. `undefined` onboards without one. */
  readonly scan?: () => Promise<TuiScanResult | undefined>
  /** Fake-model seams for the understanding the TUI runs. */
  readonly understanding?: OnboardingUnderstandingSeams
  /** Identity readers for claim owners; defaults to the real process table. */
  readonly claimOwnerSeams?: ClaimOwnerSeams
  /** Install-wide state dir; defaults to the engine's. */
  readonly stateDir?: string
  /** The bounded background summary of this machine's agent sessions; defaults to the scan runtime's. */
  readonly sessionHistory?: () => Promise<string | undefined>
  /** omo#15455: the engine's `contextFiles.agentDirOnly`; defaults to the env and the agent dir's settings. */
  readonly agentDirOnly?: () => boolean
}

export interface TuiScanResult extends TuiOnboardingScan {
  /** Scan rows and value summary, computed from this scan's events. */
  readonly context: string
  readonly inventory?: string
}

// The scan runs in the lazy onboarding-scan runtime (`tui-scan-runtime.ts`), so the TUI never grows a
// second config reader. Fail-open: a scan that cannot run onboards the user without it.
async function defaultScan(environment: OnboardingScanEnvironment, sessions: boolean): Promise<TuiScanResult> {
  return (await loadOnboardingScanRuntime()).runTuiOnboardingScan(environment, { sessions })
}

const defaultDependencies: OnboardingComponentDependencies = {
  claimOnboarding: claimWithOwner,
  completeOnboarding,
  isOnboardingComplete,
  isOnboardingClaimable: claimableWithOwner,
  releaseOnboarding,
  resetOnboarding,
}

// The owner-recording claim (pid + start identity, dead-owner takeover) ships in the onboarding-scan
// sidecar; it loads only on an install without a recorded completion. A sidecar that cannot load falls
// back to the plain claim, which still keeps two sessions from onboarding at once.
async function claimWithOwner(stateDir: string, seams?: ClaimOwnerSeams): Promise<boolean> {
  if (isOnboardingCompletionRecorded(stateDir)) return false
  let runtime
  try {
    runtime = await loadOnboardingScanRuntime()
  } catch {
    return claimOnboarding(stateDir)
  }
  return runtime.claimOnboardingOwned(stateDir, seams)
}

// The same decision as `claimWithOwner`, read without writing: no claim, or one whose owner is gone.
export async function claimableWithOwner(stateDir: string, seams?: ClaimOwnerSeams): Promise<boolean> {
  if (isOnboardingCompletionRecorded(stateDir)) return false
  let runtime
  try {
    runtime = await loadOnboardingScanRuntime()
  } catch {
    return !isOnboardingComplete(stateDir)
  }
  const state = await runtime.readOnboardingState(stateDir, seams)
  return state.completedAt === null && !state.inProgress
}

function isSessionStartEvent(v: unknown): v is SessionStartEvent {
  return isRecord(v) && "reason" in v
}

export function isExtensionContext(v: unknown): v is ExtensionContext {
  return isRecord(v) && "ui" in v
}

export function createOnboardingComponent(
  dependencies: OnboardingComponentDependencies = defaultDependencies,
): OmoSenpiComponent {
  const forcedKey = Symbol.for("omo.onboard")
  const processState = globalThis as { [forcedKey]?: boolean }
  return {
    name: "onboarding",
    register(pi: SenpiExtensionAPI, componentContext: ComponentContext): void {
      // omo#15455: an engine run for a separate assistant identity never sees the owner's past sessions, so under
      // agentDirOnly nothing of onboarding exists: no tour, no session-history read, no tools that could read it.
      if ((dependencies.agentDirOnly ?? (() => resolveAgentDirOnly({ env: process.env })))()) return
      const stateDir = dependencies.stateDir ?? getOmoNativeStateDir(process.env)
      // #12150: the tour names the skill, never its install path, so the context is identical
      // for identical builds whatever the install location. The skills listing resolves
      // the built-in `onboarding` skill by name.
      // #12544 review: a user or project skill named `onboarding` loads before extension skill
      // paths, so the listing resolves the name to that file and the built-in drops out. The
      // pointer is therefore resolved at prompt time from the listing's provenance: the name
      // form when the listing resolves to the built-in, the built-in file's absolute path when
      // it is shadowed. The path form is the old behavior's escape hatch, not a new default:
      // two installs at different paths still produce byte-identical context unless a shadow
      // is present. `disabled_skills` hiding `onboarding` leaves no listing entry, so the name
      // form would point at nothing on the `/skill:` surface; that case falls back to the path
      // too (#12544 review follow-up), because the tour itself is gated separately by
      // `omo-senpi-onboarding-disabled` and still runs.
      const builtinOnboardingSkill = join(
        getBuiltinSkillsRoot(process.env, componentContext.logger),
        "onboarding",
        "SKILL.md",
      )
      const tour = (): string => {
        const shadowed = resolveBundledSkillProvenance(pi, "onboarding", builtinOnboardingSkill).shadowed
        const disabled = readDisabledSkills(pi.cwd ?? process.cwd(), process.env).has("onboarding")
        return shadowed || disabled ? `Follow ${builtinOnboardingSkill}.` : "Follow the built-in `onboarding` skill."
      }
      const scanEnvironment = dependencies.scanEnvironment ?? (() => ({}))
      // The first onboarding turn awaits only `omo setup`'s sources (sessions: false): its rows, value
      // summary and migration inventory. Session digests are read by a second scan that starts only
      // when onboarding_understand runs, after consent. Each runs once per process, never at register(),
      // and only a success is kept: a failed run answers undefined and the next call retries it.
      const inventoryScan = onceUntilSuccess(dependencies.scan ?? (() => defaultScan(scanEnvironment(), false)))
      const understandingScan = onceUntilSuccess(dependencies.scan ?? (() => defaultScan(scanEnvironment(), true)))
      // An injected inventory replaces the scan's; the default scan then never starts for it.
      const injectedFacts = dependencies.migrationFacts
      const injected = injectedFacts === undefined ? undefined : onceUntilSuccess(injectedFacts)
      // Session history is never awaited: it starts with the claim, runs bounded in the background and
      // rides the next turn when it lands; a hang or failure just leaves it out until the next claim.
      const history = onceUntilSuccess(async () => {
        const content = await (
          dependencies.sessionHistory ??
          (async () => (await loadOnboardingScanRuntime()).onboardingHistorySummary(scanEnvironment()))
        )()
        if (content !== undefined && pending !== undefined) {
          await pi.sendMessage(
            { customType: "omo-onboarding:history", content, display: false },
            { deliverAs: "nextTurn" },
          )
        }
      })
      const withInventory = async (base: string): Promise<string> => {
        void history()
        return inventoryText(base)
      }
      // The same addition without starting the history read, so a preview consumes no one-shot work.
      const inventoryText = async (base: string): Promise<string> => {
        const result =
          injectedFacts !== undefined && dependencies.scan === undefined ? undefined : await inventoryScan()
        const facts = injected === undefined ? result?.inventory : await injected()
        const parts = [base]
        if (facts !== undefined) parts.push(` Migration inventory (from the same scan omo setup runs): ${facts}`)
        if (result !== undefined) parts.push(`\n\n${result.context}`)
        return parts.join("")
      }
      const force = () => pi.getFlag("onboard") === true && !processState[forcedKey]
      // Undefined is unclaimed; null is a successfully completed onboarding turn.
      let pending:
        | {
            id: string
            owned: boolean
            active: boolean
            end?: unknown
          }
        | null
        | undefined

      const eligible = (ctx: unknown): ctx is ExtensionContext =>
        isExtensionContext(ctx) &&
        ctx.hasUI &&
        pi.sessionKind === "interactive" &&
        pi.getFlag("omo-senpi-onboarding-disabled") !== true

      const showWelcome = (ctx: ExtensionContext): void => {
        if (ctx.mode !== "tui") return
        // The engine draws its own startup page now (logo, version, examples); this widget only
        // repeated two of those lines above the composer, so it stays out of the first screen.
        ctx.ui.setWidget("omo-onboarding", undefined)
      }
      const ownsRun = (ctx: unknown): ctx is ExtensionContext =>
        isExtensionContext(ctx) && pending != null && ctx.sessionManager.getSessionId() === pending.id

      const release = (ctx: ExtensionContext): void => {
        if (pending?.owned) dependencies.releaseOnboarding(stateDir)
        pending = undefined
        if (eligible(ctx) && !dependencies.isOnboardingComplete(stateDir)) showWelcome(ctx)
      }
      let claiming = false
      const claim = async (ctx: ExtensionContext, forced: boolean): Promise<boolean> => {
        if (pending !== undefined || claiming) return false
        claiming = true
        let owned: boolean
        try {
          owned = await dependencies.claimOnboarding(stateDir, dependencies.claimOwnerSeams)
        } finally {
          claiming = false
        }
        if (!owned && !forced) return false
        processState[forcedKey] ||= forced
        pending = { id: ctx.sessionManager.getSessionId(), owned, active: false }
        if (ctx.mode === "tui") ctx.ui.setWidget("omo-onboarding", undefined)
        return true
      }

      pi.registerTool({ ...createOnboardingSessionHistoryTool({ stateDir }) })
      const memoryTools = createOnboardingMemoryTools({
        scan: understandingScan,
        loadRuntime: loadOnboardingScanRuntime,
        ...(dependencies.understanding === undefined ? {} : { seams: dependencies.understanding }),
      })
      pi.registerTool({ ...memoryTools.understand })
      pi.registerTool({ ...memoryTools.apply })
      registerOnboardingStateRpc(pi, {
        stateDir,
        completeOnboarding: dependencies.completeOnboarding ?? completeOnboarding,
        resetOnboarding: dependencies.resetOnboarding ?? resetOnboarding,
        onReset: () => {
          pending = undefined
        },
        ...(dependencies.claimOwnerSeams === undefined ? {} : { claimOwnerSeams: dependencies.claimOwnerSeams }),
      })
      registerSessionHistoryRpc(pi)

      pi.registerFlag("onboard", {
        type: "boolean",
        default: false,
        description: "Start the guided tour.",
      })

      pi.on("session_start", async (event, ctx) => {
        if (!isSessionStartEvent(event) || event.reason !== "startup" || !eligible(ctx) || ctx.mode !== "tui") return
        if (!force()) {
          if (!dependencies.isOnboardingComplete(stateDir)) showWelcome(ctx)
          return
        }
        if (!(await claim(ctx, true))) return
        try {
          await pi.sendMessage(
            {
              customType: "omo-onboarding:bootstrap",
              content: await withInventory(`${tour()} Greet first.`),
              display: false,
            },
            { triggerTurn: true, deliverAs: "followUp" },
          )
        } catch (error) {
          release(ctx)
          throw error
        }
      })

      // Preview-safe: a preview neither claims onboarding nor starts the background history read.
      pi.on(
        "before_agent_start",
        async (event, ctx) => {
          if (!isRecord(event) || event.trigger !== "prompt" || !eligible(ctx)) return
          const preview = event.preview === true
          const forced = force()
          if (preview) {
            if (pending !== undefined || claiming) return
            if (
              !forced &&
              !(await (dependencies.isOnboardingClaimable?.(stateDir, dependencies.claimOwnerSeams) ??
                !dependencies.isOnboardingComplete(stateDir)))
            )
              return
          } else if (!(await claim(ctx, forced))) return
          if (
            (await ctx.sessionManager.getBranch()).some(
              (entry) => entry.type === "custom_message" && entry.customType === "omo-onboarding:context",
            )
          )
            return
          return {
            message: {
              customType: "omo-onboarding:context",
              display: false,
              content: await (preview ? inventoryText : withInventory)(
                forced
                  ? `${tour()} Tour using their message.`
                  : `Answer fully; greet in their language; offer a one-line tour. On request/acceptance: ${tour()}`,
              ),
            },
          }
        },
        { previewSafe: true },
      )

      pi.on("agent_start", (_event, ctx) => {
        if (ownsRun(ctx) && pending) {
          pending.active = true
          pending.end = undefined
        }
      })
      pi.on("agent_end", (event, ctx) => {
        if (!ownsRun(ctx) || !pending?.active) return
        pending.end = event
        const outcome = readAgentEndOutcome(event)
        if (!outcome.willRetry && outcome.blockedBy !== null) release(ctx)
      })
      pi.on("agent_settled", (_event, ctx) => {
        if (!ownsRun(ctx) || !pending?.active) return
        // The host can join a late user abort onto the same agent_end object.
        if (readAgentEndOutcome(pending.end).blockedBy !== null) release(ctx)
        else {
          pending = null
          try {
            dependencies.completeOnboarding?.(stateDir)
          } catch {
            // Fail-open like the claim: the held claim still keeps this install from re-onboarding.
          }
        }
      })
      pi.on("input_disposition", (event, ctx) => {
        if (ownsRun(ctx) && pending && !pending.active && isRecord(event) && event.disposition === "rejected")
          release(ctx)
      })
      for (const event of ["session_abort", "session_shutdown"]) {
        pi.on(event, (_event, ctx) => {
          if (ownsRun(ctx)) release(ctx)
        })
      }
    },
  }
}

// Concurrent callers share one in-flight run and a success is kept for the process; a rejected run
// answers undefined to everyone waiting on it and is dropped, so the next call starts a fresh one.
function onceUntilSuccess<T>(run: () => Promise<T>): () => Promise<T | undefined> {
  let kept: Promise<T> | undefined
  return () => {
    const current = (kept ??= Promise.resolve().then(run))
    return current.catch(() => {
      if (kept === current) kept = undefined
      return undefined
    })
  }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null
}
