import { spawn as spawnChild } from "node:child_process"

import { completionMessageLines, type CompletionDetails, type TaskStatus } from "@oh-my-opencode/senpi-task"
import { bunWhich, log } from "@oh-my-opencode/utils"

export const CMUX_NOTIFY_BODY_MAX_CHARS = 1000

const TRUNCATION_MARKER = "(truncated)"

const STATUS_TITLES: Readonly<Partial<Record<TaskStatus, string>>> = {
  completed: "OMO task completed",
  error: "OMO task failed",
  lost: "OMO task lost",
}

export type CmuxCompletionNotice = (detail: CompletionDetails) => void

export type CmuxNoticeDeps = {
  readonly platform?: NodeJS.Platform
  readonly which?: (command: string) => string | null
  readonly spawn?: (command: string, args: readonly string[]) => void
}

/**
 * Native `cmux notify` for a background-task completion the parent session has received (#6580), matching the
 * OpenCode edition's macOS notification. Best-effort: it runs only on macOS with cmux on PATH, and a cmux that is
 * missing or fails is logged here, never surfaced to the delivery receipt that called it.
 */
export function createCmuxCompletionNotice(deps: CmuxNoticeDeps = {}): CmuxCompletionNotice {
  const platform = deps.platform ?? process.platform
  const which = deps.which ?? bunWhich
  const spawn = deps.spawn ?? spawnDetached
  return (detail) => {
    if (platform !== "darwin") return
    try {
      const cmux = which("cmux")
      if (cmux === null) return
      spawn(cmux, [
        "notify",
        "--title",
        STATUS_TITLES[detail.status] ?? `OMO task ${detail.status}`,
        "--body",
        body(detail),
      ])
    } catch (error) {
      log("omo-senpi cmux notify failed", { error: error instanceof Error ? error.message : String(error) })
    }
  }
}

function body(detail: CompletionDetails): string {
  const text = completionMessageLines([detail]).join("\n")
  if (text.length <= CMUX_NOTIFY_BODY_MAX_CHARS) return text
  const limit = CMUX_NOTIFY_BODY_MAX_CHARS - TRUNCATION_MARKER.length
  const end = isHighSurrogate(text.charCodeAt(limit - 1)) ? limit - 1 : limit
  return `${text.slice(0, end)}${TRUNCATION_MARKER}`
}

function isHighSurrogate(codeUnit: number): boolean {
  return codeUnit >= 0xd800 && codeUnit <= 0xdbff
}

function spawnDetached(command: string, args: readonly string[]): void {
  const child = spawnChild(command, [...args], { stdio: "ignore", detached: true, windowsHide: true })
  child.on("error", (error) => log("omo-senpi cmux notify spawn failed", { error: error.message }))
  child.on("close", (code) => {
    if (code !== 0 && code !== null) log("omo-senpi cmux notify exited non-zero", { code })
  })
  child.unref()
}
