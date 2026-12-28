import { isTelemetrySwitchedOffInUserConfig } from "@oh-my-opencode/omo-config-core"
import type { TelemetryDiagnosticInput, TelemetryEnv } from "@oh-my-opencode/telemetry-core"

import type { ComponentContext, SenpiExtensionAPI } from "../../extension/types"
import { automatedRunReason } from "./omo-native-session"
import { recordOmoNativeConsent, readOmoNativeConsent } from "./omo-native-consent"
import { createOmoNativeProductConfig, getOmoNativeStateDir } from "./product-identity"
import { isTelemetryClientEnabled } from "@oh-my-opencode/telemetry-core/injected"

const SOURCE = "omo-native-notice"
const TITLE = "Anonymous telemetry"
const QUESTION =
  "OmO Native sends anonymous usage telemetry (no prompts, code, file paths, or account data) to PostHog in the United States (https://us.i.posthog.com) and to the OmO telemetry collector (https://t.omo.dev) to improve the product. " +
  'Turn it off any time with DO_NOT_TRACK=1, or set "telemetry": { "enabled": false } in ~/.omo/omo.jsonc. ' +
  "Details: https://github.com/code-yeongyu/oh-my-openagent/blob/dev/docs/legal/privacy-policy.md\n\nAllow anonymous usage telemetry?"

type ConsentUi = {
  confirm(title: string, message: string): Promise<boolean>
}

export type OmoNativeNoticeOptions = {
  readonly diagnostics?: (input: TelemetryDiagnosticInput) => void
  readonly env?: TelemetryEnv
  readonly stateDir?: string
  /** The engine's own arguments; `--no-ask-user` there says nobody answers this terminal. */
  readonly argv?: readonly string[]
}

export type OmoNativeNoticeRegistration = {
  register(pi: SenpiExtensionAPI, ctx: ComponentContext): void
}

/**
 * The first-run consent question (#14920 wave B): an interactive session with a confirm dialog is
 * asked once; the answer is persisted before any telemetry decision reads it. A session with no
 * dialog (headless, print, RPC) asks nothing and writes nothing, so such runs count as not
 * consented. Only an interactive TUI session has that dialog: senpi's RPC mode binds a real UI context
 * whose `confirm` is forwarded to the client, and print mode's no-op `confirm` answers `false`, so the
 * presence of `confirm` proves nothing. Asking in an RPC session held `open_session` forever, because
 * no client can answer while the session is still opening (#15213, #15196). The question is skipped when the machine
 * already opted out, through the env matrix or the persisted switch the question itself names, or runs automated,
 * because that user has already decided. It is also skipped under `--no-ask-user`: a dialog there holds the session's
 * first prompt until a person comes by.
 */
export function createOmoNativeNoticeRegistration(options: OmoNativeNoticeOptions = {}): OmoNativeNoticeRegistration {
  const env = options.env ?? process.env
  const stateDir = options.stateDir ?? getOmoNativeStateDir(env)
  const argv = options.argv ?? process.argv
  let diagnosticEmitted = false

  const reportOnce = (error: unknown): void => {
    if (diagnosticEmitted) return
    diagnosticEmitted = true
    options.diagnostics?.({
      event: "telemetry_capture_failed",
      source: SOURCE,
      error,
      errorKind: error instanceof Error ? "error" : "non_error",
    })
  }

  const mayAsk = (): boolean => {
    try {
      return (
        !argv.includes("--no-ask-user") &&
        automatedRunReason(env) === undefined &&
        !isTelemetrySwitchedOffInUserConfig(env) &&
        isTelemetryClientEnabled({ env, product: createOmoNativeProductConfig() })
      )
    } catch {
      return false
    }
  }

  return {
    register(pi, _ctx) {
      pi.on("session_start", (_payload, eventCtx) => {
        const ui = consentUi(eventCtx)
        if (ui === undefined) return
        if (readOmoNativeConsent(stateDir) !== undefined) return
        if (!mayAsk()) return
        return (async () => {
          let allowed: boolean
          try {
            allowed = await ui.confirm(TITLE, QUESTION)
          } catch (error) {
            reportOnce(error)
            return
          }
          recordOmoNativeConsent(stateDir, allowed ? "accepted" : "declined", (input) =>
            reportOnce(input.error ?? input),
          )
        })()
      })
    },
  }
}

function consentUi(value: unknown): ConsentUi | undefined {
  if (typeof value !== "object" || value === null) return undefined
  const ctx = value as Record<string, unknown>
  if (ctx["mode"] !== "tui" || ctx["hasUI"] !== true) return undefined
  const ui = ctx["ui"]
  if (typeof ui !== "object" || ui === null) return undefined
  const confirm = (ui as Record<string, unknown>)["confirm"]
  return typeof confirm === "function"
    ? { confirm: (title, message) => (confirm as (t: string, m: string) => Promise<boolean>)(title, message) }
    : undefined
}
