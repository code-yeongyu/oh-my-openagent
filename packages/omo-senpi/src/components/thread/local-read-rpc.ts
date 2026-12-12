import { reportUnexpected } from "../omo-sdk/unexpected-port"
import type { SenpiExtensionAPI } from "../../extension/types"
import type { ReadManager } from "./local-read"
import { loadSenpiProjector } from "./remote/senpi-projector"

export const LOCAL_PAGE = "omo.thread.read_page"

export function registerLocalRead(pi: SenpiExtensionAPI, warn: (line: string, cause?: unknown) => void) {
  if (!pi.rpc?.handle) return
  function report(id: string, reason: unknown, error?: unknown) {
    reportUnexpected((cause) => warn(["thread_read", id, String(reason)].join(" "), cause), error)
  }
  let manager: ReadManager | undefined
  pi.on("session_start", (_event, ctx) => {
    manager = (ctx as { sessionManager?: ReadManager } | undefined)?.sessionManager
  })
  pi.on("session_shutdown", () => {
    manager = undefined
  })
  pi.rpc.handle(
    LOCAL_PAGE,
    async (data) => {
      const current = manager
      const { answerLocalPage, localReadFailure } = await import("#omo-thread-client-runtime")
      if (!current) {
        report("unloaded", "unknown_session")
        return localReadFailure("unknown_session")
      }
      try {
        const page = await answerLocalPage(current, data, await loadSenpiProjector())
        if (page.kind === "error") report(current.getSessionId(), page.error.details?.reason ?? page.error.code)
        return page
      } catch (error) {
        const name = error instanceof Error ? error.name : undefined
        const reason =
          name === "TimeoutError"
            ? "request_timeout"
            : name === "SessionDisposedError"
              ? "session_closing"
              : name === "SessionTranscriptUnreadableError"
                ? "transcript_unreadable"
                : "host_read_failed"
        report(current.getSessionId(), reason, error)
        return localReadFailure(reason)
      }
    },
    { observe: "session" },
  )
}
