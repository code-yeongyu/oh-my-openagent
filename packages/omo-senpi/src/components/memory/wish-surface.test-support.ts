import type { MemoryIdentity } from "@oh-my-opencode/memory-core"
import { createMemoryWiring } from "./wiring"
import { createMemoryIdentityContext } from "./context"
import { createMemoryBinding } from "./binding"
import {
  MemoryFakeExtensionAPI,
  componentContext,
  loadedMemoryConfig,
  memorySettings,
  sessionContext,
} from "./memory.test-support"

export function wishSurface({ id: identity, paths: identityPaths }: MemoryIdentity) {
  const binding = createMemoryBinding({ identity, repoPath: identityPaths.repo, boundAt: Date.now() })
  const context = createMemoryIdentityContext({ identity, identityPaths, binding })
  const cleanup: Array<() => Promise<void>> = []
  return {
    async dispose() {
      for (const done of cleanup) await done()
    },
    async turn(id: string, kind = "interactive", sender?: string) {
      const pi = new MemoryFakeExtensionAPI()
      const wiring = createMemoryWiring({
        sessions: new Map([[id, { context }]]),
        loadConfig: () => loadedMemoryConfig(memorySettings()),
        cwd: () => identityPaths.repo,
        env: kind === "child" ? { OMO_SENPI_TASK_RPC_CHILD: "1" } : {},
      })
      wiring.registerStatic(pi, componentContext())
      const notifications: { message: string; level: string }[] = []
      const session = sessionContext({ sessionId: id, notifications })
      const ctx = {
        ...session,
        mode: kind === "rpc" ? "rpc" : "tui",
        ui: { ...session.ui, setStatus() {} },
        hasUI: kind !== "unattended",
        sessionManager: { ...session.sessionManager, getBranch: () => [] },
      }
      const prompt = "Hello"
      cleanup.push(() =>
        wiring.onSessionShutdown({ sessionId: id, reason: "quit", deadlineAt: Date.now() + 5000, eventCtx: ctx }),
      )
      await pi.dispatch(
        "input",
        {
          type: "input",
          inputId: id,
          text: prompt,
          source: kind === "rpc" ? "rpc" : kind === "scheduled" ? "scheduled" : "interactive",
          attribution: kind === "agent" ? "agent" : "user",
          inputSender: sender ? { id: sender } : undefined,
        },
        ctx,
      )
      await pi.dispatch(
        "before_agent_start",
        { type: "before_agent_start", systemPrompt: "base", prompt, trigger: "prompt" },
        ctx,
      )
      return {
        lines: () => [
          ...notifications.map((n) => n.message).filter((m) => m.includes("/agreements")),
          ...pi.entries.flatMap((e) =>
            e.data && typeof e.data === "object" && "wish" in e.data ? [String(e.data.wish)] : [],
          ),
        ],
        close: async () => {
          await pi.dispatch("session_shutdown", { type: "session_shutdown", reason: "quit" }, ctx)
        },
      }
    },
  }
}
