import * as z from "zod"

import type { OmoHarnessId } from "./harness"

const positiveInteger = z.number().int().positive()
const nonNegativeInteger = z.number().int().nonnegative()

/**
 * The `computer` block: desktop computer use in omo-senpi. Every key is optional because the defaults
 * depend on the host (`enabled`, `stop_hotkey`); the computer-use component resolves them.
 */
export const OmoComputerSettingsLayerSchema = z
  .object({
    enabled: z
      .boolean()
      .describe(
        "Experimental: register the computer tool in OmO Native sessions (default: on where the host is supported; false leaves it unregistered)",
      ),
    display: z.string().min(1),
    showCursor: z.boolean().describe("Show the display-only macOS cursor overlay (default: true; false hides it)"),
    max_width: positiveInteger,
    max_height: positiveInteger,
    screenshot_max_bytes: positiveInteger,
    stop_hotkey: z.string().min(1),
    allow_host_relay_only_stop: z.boolean(),
    macos_canary: z.enum(["session", "off"]),
    audit_log: z.object({ enabled: z.boolean() }).partial().strict(),
    screenshot_gc: z
      .object({ enabled: z.boolean(), stale_ms: nonNegativeInteger, scan_interval_ms: nonNegativeInteger })
      .partial()
      .strict(),
    engine_path: z.string().min(1),
    cua_adapter: z.boolean(),
    run_sandbox: z
      .enum(["vm", "quickjs"])
      .describe("Where `run` code executes (default: vm; reserved: every run uses vm until the QuickJS cell lands)"),
    intervention: z
      .enum(["continue", "pause"])
      .describe("What a background action does while the user uses the target app (default: continue)"),
    macos_key_priming: z
      .enum(["on", "off"])
      .describe("macOS background keys first make the target window key (default: off)"),
    trace: z.boolean().describe("Per-request timing traces (default: false)"),
    previous_tool: z
      .boolean()
      .describe(
        "Use the computer tool where this release would use computer use in eval cells (default: false; takes effect in a new session)",
      ),
  })
  .partial()
  .strict()
  .describe(
    "Experimental computer use in OmO Native: screenshots, windows, accessibility trees and native mouse and keyboard input. Every key is optional; defaults depend on the host.",
  )

export const OmoComputerSettingsSchema = OmoComputerSettingsLayerSchema

export type OmoComputerSettings = z.infer<typeof OmoComputerSettingsSchema>

type ComputerSettingKey = keyof OmoComputerSettings
type ComputerSettingPath = `computer.${ComputerSettingKey}`

export const COMPUTER_HARNESS_SUPPORT: Record<ComputerSettingPath, readonly OmoHarnessId[]> = {
  "computer.enabled": ["native"],
  "computer.display": ["native"],
  "computer.showCursor": ["native"],
  "computer.max_width": ["native"],
  "computer.max_height": ["native"],
  "computer.screenshot_max_bytes": ["native"],
  "computer.stop_hotkey": ["native"],
  "computer.allow_host_relay_only_stop": ["native"],
  "computer.macos_canary": ["native"],
  "computer.audit_log": ["native"],
  "computer.screenshot_gc": ["native"],
  "computer.engine_path": ["native"],
  "computer.cua_adapter": ["native"],
  "computer.run_sandbox": ["native"],
  "computer.intervention": ["native"],
  "computer.macos_key_priming": ["native"],
  "computer.trace": ["native"],
  "computer.previous_tool": ["native"],
} as const
