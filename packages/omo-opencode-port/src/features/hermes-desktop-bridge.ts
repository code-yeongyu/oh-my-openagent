// Hermes-parity reimplementation (Nous Research Hermes Agent, MIT).
// Desktop bridge contract (S6-D01..D04, W10): the seam between the
// Hermes desktop surface and this port's surfaces, over injected
// deps. Window/session/file operations ride the existing
// desktop-toolkit runner substrate (DesktopRunner argv dep from
// src/features/desktop-toolkit.ts — same keys, same tool names);
// gateway comms ride the canonical tui_gateway method table
// (hermes-tui-gateway.ts) through an injected call dep. This module
// ships no Electron app and claims no tools: absent deps refuse by
// exact name. Screens catalogued from the upstream apps/desktop
// inventory are data, not rendered surfaces (the host owns them).

import { defineFeature, type FeatureContext, type MicroFeature } from "../kernel/micro-feature.ts"
import {
  DESKTOP_TOOLKIT_TOOLS,
  desktopToolTier,
  NO_WINDOW_LIST_API_ERROR,
  parseWmctrlWindows,
  type DesktopRunner,
  type DesktopRunnerResult,
} from "./desktop-toolkit.ts"
import { HERMES_TUI_RPC_METHODS } from "./hermes-tui-gateway.ts"

export interface HermesDesktopBridgeDeps {
  /** Desktop argv runner (desktop-toolkit substrate keys). */
  runner?: DesktopRunner
  run?: DesktopRunner
  spawnSyncImpl?: DesktopRunner
  /** Canonical gateway call dep: (method, params) -> result. */
  callGateway?: (method: string, params: Record<string, unknown>) => Promise<unknown> | unknown
  /** Desktop self-update probe dep (D04); absent refuses by name. */
  checkDesktopUpdate?: () => Promise<{ latestVersion?: string; available?: boolean }> | { latestVersion?: string; available?: boolean }
  gatewayMethodNames?: readonly string[]
  nowMs?: () => number
}

export type HermesDesktopBridgeResult =
  | { ok: true; [key: string]: unknown }
  | { ok: false; code: string; error: string }

function refusal(code: string, error: string): HermesDesktopBridgeResult {
  return { ok: false, code, error }
}

/** Desktop top screens (S6-D03 inventory names; host-owned surfaces). */
export const HERMES_DESKTOP_SCREENS: readonly string[] = [
  "chat",
  "agents",
  "agent-settings",
  "capabilities",
  "command-center",
  "command-palette",
  "cron",
  "gateway",
  "inbox",
  "learning",
  "library",
  "messaging",
  "discovery",
  "overlays",
]

export interface HermesDesktopCapabilities {
  tools: readonly string[]
  tiers: Record<string, string>
  runnerConfigured: boolean
  windowApi: "wmctrl" | "none"
  gatewayMethodCount: number
  gatewayConfigured: boolean
  screens: readonly string[]
}

interface RunOutcome {
  ok: boolean
  stdout: string
  error?: string
}

function toText(value: string | Uint8Array | undefined): string {
  if (value === undefined) return ""
  return typeof value === "string" ? value : new TextDecoder().decode(value)
}

async function runText(runner: DesktopRunner, command: string, args: readonly string[]): Promise<RunOutcome> {
  let raw: DesktopRunnerResult | string | Uint8Array
  try {
    raw = await runner(command, [...args], {})
  } catch (err) {
    return { ok: false, stdout: "", error: err instanceof Error ? err.message : String(err) }
  }
  if (typeof raw === "string" || raw instanceof Uint8Array) return { ok: true, stdout: toText(raw) }
  if (raw.error !== undefined && raw.error !== null) {
    return { ok: false, stdout: toText(raw.stdout), error: raw.error instanceof Error ? raw.error.message : String(raw.error) }
  }
  const status = raw.status ?? 0
  if (status !== 0) return { ok: false, stdout: toText(raw.stdout), error: `exit ${status}` }
  return { ok: true, stdout: toText(raw.stdout) }
}

const WINDOW_ID_PATTERN = /^(0x)?[0-9a-fA-F]+$/i

export interface HermesDesktopBridgeService {
  capabilities(): HermesDesktopCapabilities
  probe(): Promise<HermesDesktopCapabilities>
  listWindows(): Promise<HermesDesktopBridgeResult>
  activateWindow(id: string): Promise<HermesDesktopBridgeResult>
  openTarget(target: string): Promise<HermesDesktopBridgeResult>
  notify(title: string, body?: string): Promise<HermesDesktopBridgeResult>
  clipboardRead(): Promise<HermesDesktopBridgeResult>
  clipboardWrite(text: string): Promise<HermesDesktopBridgeResult>
  callGateway(method: string, params?: Record<string, unknown>): Promise<HermesDesktopBridgeResult>
  checkForUpdate(): Promise<HermesDesktopBridgeResult>
}

export function createHermesDesktopBridge(deps: HermesDesktopBridgeDeps = {}): HermesDesktopBridgeService {
  const runner: DesktopRunner | undefined = deps.runner ?? deps.run ?? deps.spawnSyncImpl
  const methodNames = deps.gatewayMethodNames ?? HERMES_TUI_RPC_METHODS

  function runnerRefusal(what: string): HermesDesktopBridgeResult {
    return refusal(
      "desktop_runner_not_configured",
      `hermes desktop bridge: ${what} requires dep 'runner' (DesktopRunner from the desktop-toolkit substrate); refused by name`,
    )
  }

  function capabilities(): HermesDesktopCapabilities {
    const tiers: Record<string, string> = {}
    for (const tool of DESKTOP_TOOLKIT_TOOLS) tiers[tool] = desktopToolTier(tool)
    return {
      tools: DESKTOP_TOOLKIT_TOOLS,
      tiers,
      runnerConfigured: runner !== undefined,
      windowApi: runner !== undefined ? "wmctrl" : "none",
      gatewayMethodCount: methodNames.length,
      gatewayConfigured: deps.callGateway !== undefined,
      screens: HERMES_DESKTOP_SCREENS,
    }
  }

  return {
    capabilities,
    async probe(): Promise<HermesDesktopCapabilities> {
      return capabilities()
    },
    async listWindows(): Promise<HermesDesktopBridgeResult> {
      if (runner === undefined) return runnerRefusal("window.list")
      const outcome = await runText(runner, "wmctrl", ["-l"])
      if (!outcome.ok) return refusal("window_list_unavailable", NO_WINDOW_LIST_API_ERROR)
      return { ok: true, windows: parseWmctrlWindows(outcome.stdout) }
    },
    async activateWindow(id: string): Promise<HermesDesktopBridgeResult> {
      if (runner === undefined) return runnerRefusal("window.activate")
      const trimmed = id.trim()
      if (!WINDOW_ID_PATTERN.test(trimmed)) {
        return refusal("window_id_invalid", `hermes desktop bridge: window id '${id}' is not a valid window id; refused`)
      }
      const outcome = await runText(runner, "wmctrl", ["-i", "-a", trimmed])
      if (!outcome.ok) return refusal("window_activate_failed", outcome.error ?? "wmctrl activate failed")
      return { ok: true, windowId: trimmed }
    },
    async openTarget(target: string): Promise<HermesDesktopBridgeResult> {
      if (runner === undefined) return runnerRefusal("open")
      const trimmed = target.trim()
      if (trimmed === "" || trimmed.length > 2048 || trimmed.startsWith("-") || /[\u0000-\u001f\u007f]/.test(trimmed)) {
        return refusal("open_target_invalid", "hermes desktop bridge: open target refused (empty, oversized, flag-shaped, or control chars)")
      }
      const outcome = await runText(runner, "xdg-open", [trimmed])
      if (!outcome.ok) return refusal("open_failed", outcome.error ?? "xdg-open failed")
      return { ok: true, target: trimmed }
    },
    async notify(title: string, body?: string): Promise<HermesDesktopBridgeResult> {
      if (runner === undefined) return runnerRefusal("notify")
      const args = [title, ...(body !== undefined && body !== "" ? [body] : [])]
      const outcome = await runText(runner, "notify-send", args)
      if (!outcome.ok) return refusal("notify_unavailable", outcome.error ?? "notify-send unavailable on this compositor")
      return { ok: true }
    },
    async clipboardRead(): Promise<HermesDesktopBridgeResult> {
      if (runner === undefined) return runnerRefusal("clipboard.read")
      const wayland = await runText(runner, "wl-paste", ["--no-newline"])
      if (wayland.ok) return { ok: true, text: wayland.stdout }
      const x11 = await runText(runner, "xclip", ["-selection", "clipboard", "-o"])
      if (x11.ok) return { ok: true, text: x11.stdout }
      return refusal("clipboard_unavailable", "hermes desktop bridge: no clipboard reader available (wl-paste and xclip both refused)")
    },
    async clipboardWrite(text: string): Promise<HermesDesktopBridgeResult> {
      if (runner === undefined) return runnerRefusal("clipboard.write")
      const runnerWithInput: DesktopRunner = (command, args) => runner(command, args, { input: text })
      const wayland = await runText(runnerWithInput, "wl-copy", [])
      if (wayland.ok) return { ok: true }
      const x11 = await runText(runnerWithInput, "xclip", ["-selection", "clipboard"])
      if (x11.ok) return { ok: true }
      return refusal("clipboard_unavailable", "hermes desktop bridge: no clipboard writer available (wl-copy and xclip both refused)")
    },
    async callGateway(method: string, params: Record<string, unknown> = {}): Promise<HermesDesktopBridgeResult> {
      if (deps.callGateway === undefined) {
        return refusal(
          "gateway_not_configured",
          `hermes desktop bridge: gateway call '${method}' requires dep 'callGateway' (canonical tui_gateway transport); refused by name`,
        )
      }
      if (!methodNames.includes(method)) {
        return refusal("method_not_found", `unknown method: ${method}`)
      }
      const result = await deps.callGateway(method, params)
      return { ok: true, method, result }
    },
    async checkForUpdate(): Promise<HermesDesktopBridgeResult> {
      if (deps.checkDesktopUpdate === undefined) {
        return refusal(
          "desktop_updater_not_configured",
          "hermes desktop bridge: self-update check requires dep 'checkDesktopUpdate' (the host app updater owns the feed); refused by name",
        )
      }
      const update = await deps.checkDesktopUpdate()
      return { ok: true, available: update.available ?? false, latestVersion: update.latestVersion }
    },
  }
}

export function createHermesDesktopBridgeFeature(deps: HermesDesktopBridgeDeps = {}): MicroFeature<Record<string, unknown>> {
  return defineFeature<Record<string, unknown>>({
    name: "hermes-desktop-bridge",
    apiVersion: 1,
    provides: ["hermes-desktop-bridge"],
    configSchema: {
      parse: (input: unknown) => (input !== null && typeof input === "object" && !Array.isArray(input) ? (input as Record<string, unknown>) : {}),
    },
    init(ctx: FeatureContext<Record<string, unknown>>) {
      ctx.services.set("hermes-desktop-bridge", createHermesDesktopBridge(deps))
      ctx.log("hermes-desktop-bridge ready", { screens: HERMES_DESKTOP_SCREENS.length })
      return {}
    },
  })
}
