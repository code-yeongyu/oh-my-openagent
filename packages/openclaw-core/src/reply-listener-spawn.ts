import { dirname } from "node:path"
import { spawn } from "@oh-my-opencode/utils/runtime"
import { createReplyListenerDaemonEnv, REPLY_LISTENER_DAEMON_IDENTITY_MARKER } from "./reply-listener-process"
import { REPLY_LISTENER_STARTUP_TOKEN_ENV } from "./reply-listener-state"

export interface ReplyListenerSpawnProcess {
  pid: number | undefined
  unref(): void
}

export function spawnReplyListenerDaemon(daemonScript: string, startupToken: string): ReplyListenerSpawnProcess {
  return spawn(["bun", "run", daemonScript, REPLY_LISTENER_DAEMON_IDENTITY_MARKER], {
    detached: true,
    stdio: ["ignore", "ignore", "ignore"],
    // The runtime reads its own configuration from the folder it starts in.
    cwd: dirname(daemonScript),
    env: createReplyListenerDaemonEnv({
      [REPLY_LISTENER_STARTUP_TOKEN_ENV]: startupToken,
    }),
  })
}
