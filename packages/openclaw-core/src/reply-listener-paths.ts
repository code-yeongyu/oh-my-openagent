import { existsSync, mkdirSync } from "fs"
import { omoHomeDir, userHomeDir } from "@oh-my-opencode/utils/home-directory"
import { join } from "path"

export const REPLY_LISTENER_SECURE_FILE_MODE = 0o600

function resolveReplyListenerHomeDir(): string {
  return process.env.HOME ?? process.env.USERPROFILE ?? userHomeDir()
}

function getReplyListenerStateDir(): string {
  return join(omoHomeDir(process.env, resolveReplyListenerHomeDir()), "openclaw", "state")
}

export function getReplyListenerPidFilePath(): string {
  return join(getReplyListenerStateDir(), "reply-listener.pid")
}

export function getReplyListenerStateFilePath(): string {
  return join(getReplyListenerStateDir(), "reply-listener-state.json")
}

export function getReplyListenerConfigFilePath(): string {
  return join(getReplyListenerStateDir(), "reply-listener-config.json")
}

export function getReplyListenerLogFilePath(): string {
  return join(getReplyListenerStateDir(), "reply-listener.log")
}

export function ensureReplyListenerStateDir(): void {
  const stateDir = getReplyListenerStateDir()
  if (!existsSync(stateDir)) {
    mkdirSync(stateDir, { recursive: true, mode: 0o700 })
  }
}
