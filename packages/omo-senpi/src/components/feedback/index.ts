import { join } from "node:path"
import type { CredentialStore } from "@oh-my-opencode/account-core"

import { deferUntilAfterFirstPaint } from "../../extension/startup-deferral"
import type { OmoSenpiComponent, SenpiExtensionAPI } from "../../extension/types"
import { resolveAgentHome } from "../agent-home/resolve-agent-home"
import { OMO_SENPI_VERSION } from "../telemetry/product-identity"
import { createCrashMarker, isProcessAlive, type AbnormalExit, type CrashMarkerIo } from "./crash-marker"
import type { FeedbackDraft, FeedbackKind, UploadRedactor } from "./draft"
import {
  feedbackRuntimeLoadFailure,
  loadFeedbackRuntime,
  type FeedbackRuntimeLoader,
  type FeedbackRuntimeModule,
} from "./runtime-loader"
import type { FeedbackCommandUi, FeedbackCore, FeedbackSessionLike } from "./runtime"
import type { ReportTransport, SubmitResult } from "./submit"

export const FEEDBACK_PREPARE_RPC_METHOD = "omo.feedback.prepare"
export const FEEDBACK_SUBMIT_RPC_METHOD = "omo.feedback.submit"
const DEFAULT_API_ORIGIN = "https://api.omo.dev"

export interface FeedbackComponentOptions {
  readonly env?: Readonly<Record<string, string | undefined>>
  readonly transport?: ReportTransport
  readonly stateDir?: string
  readonly omoVersion?: string
  readonly senpiVersion?: string
  readonly channel?: string
  readonly now?: () => Date
  readonly loadRuntime?: FeedbackRuntimeLoader
  readonly credentialStore?: CredentialStore
  readonly crashMarker?: Partial<CrashMarkerIo>
  readonly watchStopSignals?: (stop: () => void) => void
}

// A notice, never a dialog: a terminal an orchestrator starts gets its task typed in right after start, and a dialog
// opened at first paint would take that input (oh-my-openagent#17092).
const CRASH_NOTICE =
  "OmO stopped unexpectedly last time. Run /bug to send a problem report; you see exactly what is sent before anything goes."

const crashSectionText = (exits: readonly AbnormalExit[]): string =>
  exits.map((exit) => `An OmO session started ${exit.startedAt} ended without a clean exit.`).join("\n")

// SIGHUP (terminal closed) and SIGTERM are deliberate stops, not crashes. Once the listener is gone the signal is raised
// again so the process still ends the way it would have without it. Every /new, /resume and reload registers this
// component again, so the process keeps one listener pair that stops the latest generation's marker: a pair per
// generation would pin each retired generation for the life of the process.
let stopTrackedProcess: (() => void) | undefined
const onStopSignal = (signal: "SIGHUP" | "SIGTERM"): void => {
  stopTrackedProcess?.()
  if (process.listenerCount(signal) === 0) process.kill(process.pid, signal)
}
const stopSignalListeners = { SIGHUP: () => onStopSignal("SIGHUP"), SIGTERM: () => onStopSignal("SIGTERM") }
const watchProcessStopSignals = (stop: () => void): void => {
  stopTrackedProcess = stop
  for (const signal of ["SIGHUP", "SIGTERM"] as const) {
    const listener = stopSignalListeners[signal]
    if (!process.listeners(signal).includes(listener)) process.once(signal, listener)
  }
}

type SessionLike = FeedbackSessionLike

const hostRedactor = (pi: SenpiExtensionAPI): UploadRedactor | undefined => {
  const redact = pi.redactForUpload
  if (redact === undefined) return undefined
  return (text) => {
    const result = redact(text)
    return { text: result.text, count: Object.values(result.counts).reduce((sum, n) => sum + n, 0) }
  }
}

const sessionIdOf = (ctx: SessionLike | undefined): string | undefined => {
  try {
    return ctx?.sessionManager?.getSessionId?.()
  } catch {
    return undefined
  }
}

export const FEEDBACK_UNAVAILABLE =
  "Feedback needs an OmO runtime that can remove secrets before upload. Update OmO and try again."

export function createFeedbackComponent(options: FeedbackComponentOptions = {}): OmoSenpiComponent {
  return {
    name: "feedback",
    register(pi, componentCtx) {
      const { logger } = componentCtx
      const env = options.env ?? process.env
      const omoVersion = options.omoVersion ?? OMO_SENPI_VERSION
      const senpiVersion = options.senpiVersion ?? pi.hostVersion ?? "unknown"
      const stateDir = () => options.stateDir ?? join(resolveAgentHome({ env }), "omo-senpi")
      const crashMarker = createCrashMarker(stateDir, {
        pid: options.crashMarker?.pid ?? process.pid,
        isAlive: options.crashMarker?.isAlive ?? isProcessAlive,
        now: options.crashMarker?.now ?? options.now ?? (() => new Date()),
      })
      let trackingThisProcess = false
      // The stopped runs the notice named; the next /bug in this process reports them, once.
      let unreportedExits: readonly AbnormalExit[] = []
      const liveSessions = new Map<string, SessionLike>()
      let latestSessionId: string | undefined
      pi.on("session_start", (_payload, ctx) => {
        // senpi's RPC mode binds a real UI context too (hasUI: true), with no person to answer the offer.
        if (
          !trackingThisProcess &&
          Reflect.get(Object(ctx), "mode") === "tui" &&
          Reflect.get(Object(ctx), "hasUI") === true &&
          env.OMO_NATIVE_SURFACE !== "desktop"
        ) {
          trackingThisProcess = true
          trackThisProcess(ctx)
        }
        const id = sessionIdOf(ctx as SessionLike | undefined)
        if (id === undefined) return
        liveSessions.set(id, ctx as SessionLike)
        latestSessionId = id
      })
      pi.on("session_shutdown", (payload, ctx) => {
        if (Reflect.get(Object(payload), "reason") === "quit") crashMarker.markStopped()
        const id = sessionIdOf(ctx as SessionLike | undefined)
        if (id === undefined) return
        liveSessions.delete(id)
        if (latestSessionId === id) latestSessionId = [...liveSessions.keys()].at(-1)
      })
      const sessionForRpc = (input: unknown): SessionLike | undefined => {
        const requested: unknown = Reflect.get(Object(input), "sessionId")
        if (requested === null) return undefined
        if (typeof requested === "string") return liveSessions.get(requested)
        return latestSessionId === undefined ? undefined : liveSessions.get(latestSessionId)
      }

      const loadRuntime = options.loadRuntime ?? loadFeedbackRuntime
      let runtimeModule: FeedbackRuntimeModule | undefined
      const runtimeOf = async (): Promise<FeedbackRuntimeModule> => {
        if (runtimeModule !== undefined) return runtimeModule
        try {
          runtimeModule = await loadRuntime()
        } catch (error) {
          throw new Error(feedbackRuntimeLoadFailure(error))
        }
        return runtimeModule
      }
      let core: FeedbackCore | undefined
      const coreOf = async (): Promise<FeedbackCore> => {
        if (core !== undefined) return core
        const runtime = await runtimeOf()
        core ??= runtime.createFeedbackCore({
          env,
          now: options.now,
          omoVersion,
          senpiVersion,
          channel: options.channel,
          logger,
          stateDir,
          apiOrigin: () => env.OMO_SERVICE_API_URL ?? DEFAULT_API_ORIGIN,
          transport: options.transport ?? ((url, init) => fetch(url, init)),
        })
        return core
      }

      const prepare = async (
        session: SessionLike | undefined,
        input: unknown,
      ): Promise<FeedbackDraft | { kind: "unavailable"; reason: string }> => {
        const redact = hostRedactor(pi)
        if (redact === undefined) return { kind: "unavailable", reason: FEEDBACK_UNAVAILABLE }
        return (await coreOf()).prepare(session, input, redact)
      }

      const submit = async (input: unknown): Promise<SubmitResult> => {
        const redact = hostRedactor(pi)
        if (redact === undefined) return { kind: "refused", reason: "unavailable" }
        return (await coreOf()).submit(input, redact)
      }

      pi.rpc?.handle?.(FEEDBACK_PREPARE_RPC_METHOD, (input) => prepare(sessionForRpc(input), input))
      pi.rpc?.handle?.(FEEDBACK_SUBMIT_RPC_METHOD, submit)

      const runCommand = async (kind: FeedbackKind, args: string, ctx: unknown, input: unknown = {}): Promise<void> => {
        const ui = Reflect.get(Object(ctx), "ui") as FeedbackCommandUi | undefined
        if (ui === undefined) return
        const redact = hostRedactor(pi)
        if (redact === undefined) {
          ui.notify(FEEDBACK_UNAVAILABLE, "warning")
          return
        }
        let runtime: FeedbackRuntimeModule
        try {
          runtime = await runtimeOf()
        } catch (error) {
          ui.notify(error instanceof Error ? error.message : String(error), "error")
          return
        }
        await runtime.runFeedbackCommand({
          kind,
          args,
          ui,
          env,
          credentialStore: options.credentialStore,
          prepare: async () => (await coreOf()).prepare(ctx as SessionLike, input, redact),
          submit: async (input, capture) => (await coreOf()).submit(input, redact, capture),
          replay: {
            stateDir: stateDir(),
            redact,
            transport: options.transport ?? ((url, init) => fetch(url, init)),
            ...(typeof (ctx as SessionLike).cwd === "string" ? { cwd: (ctx as { cwd: string }).cwd } : {}),
          },
        })
      }

      const offerAbnormalExitReport = (exits: readonly AbnormalExit[], ctx: unknown): void => {
        const ui = Reflect.get(Object(ctx), "ui") as FeedbackCommandUi | undefined
        if (ui === undefined) return
        unreportedExits = exits
        ui.notify(CRASH_NOTICE, "info")
      }

      const reportBug = (args: string, ctx: unknown): Promise<void> => {
        if (/^retry(?:\s|$)/.test(args.trim())) return runCommand("bug", args, ctx)
        const exits = unreportedExits
        unreportedExits = []
        if (exits.length === 0) return runCommand("bug", args, ctx)
        return runCommand("bug", args, ctx, { sections: [{ id: "crash", text: crashSectionText(exits) }] })
      }

      function trackThisProcess(ctx: unknown): void {
        let exits: AbnormalExit[]
        try {
          exits = crashMarker.takeAbnormalExits()
          crashMarker.markRunning()
        } catch (error) {
          componentCtx.logger.warn("omo-senpi feedback could not record this session for crash reports", error)
          return
        }
        ;(options.watchStopSignals ?? watchProcessStopSignals)(() => crashMarker.markStopped())
        if (exits.length === 0 || crashMarker.askingDisabled()) return
        deferUntilAfterFirstPaint(componentCtx, "feedback crash report notice", () =>
          offerAbnormalExitReport(exits, ctx),
        )
      }

      pi.registerCommand("feedback", {
        description: "Send feedback or an idea to the OmO team",
        argumentHint: "[your feedback]",
        handler: (args: string, ctx: unknown) => runCommand("feedback", args, ctx),
      })
      pi.registerCommand("bug", {
        description: "Report a problem to the OmO team",
        argumentHint: "[what went wrong]",
        handler: reportBug,
      })
    },
  }
}
