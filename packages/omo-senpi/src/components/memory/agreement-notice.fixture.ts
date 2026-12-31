// Each invocation opens the same durable identity in a fresh host process.
import { MEMORY_BINDING_CUSTOM_TYPE } from "./binding"
import { AGREEMENT_FLAGGED_ENTRY_TYPE } from "./agreement-notice"
import { createMemoryComponent } from "./index"
import {
  MemoryFakeExtensionAPI,
  componentContext,
  loadedMemoryConfig,
  memorySettings,
  sessionContext,
} from "./memory.test-support"

const [root, mode, binding] = process.argv.slice(2)
if (!root || !mode || !binding) throw new Error("missing memory root or session mode")
const pi = new MemoryFakeExtensionAPI()
const settings = memorySettings({ sync: { enabled: false } })
createMemoryComponent({
  env: { OMO_MEMORY_HOME: root, OMO_SENPI_TASK_RPC_CHILD: mode === "child" ? "1" : "0" },
  resolveCwd: () => root,
  loadConfig: () => loadedMemoryConfig(settings),
}).register(pi, componentContext())
const session = sessionContext({
  sessionId: mode,
  entries: [{ type: "custom", customType: MEMORY_BINDING_CUSTOM_TYPE, data: JSON.parse(binding) }],
})
const ctx = {
  ...session,
  hasUI: mode !== "headless",
  sessionManager: { ...session.sessionManager, getBranch: async () => [] },
}
await pi.dispatch("session_start", { attended: mode !== "unattended" }, ctx)
const turn = async () => {
  const start = pi.entries.length
  await pi.dispatch("before_agent_start", { type: "before_agent_start", prompt: "hello", systemPrompt: "base" }, ctx)
  return pi.entries
    .slice(start)
    .filter((entry) => entry.customType === AGREEMENT_FLAGGED_ENTRY_TYPE)
    .map((entry) => entry.data)
}
const notices = [await turn()]
if (mode === "interactive") notices.push(await turn())
await pi.dispatch("session_shutdown", { reason: "quit" }, ctx)
console.log(JSON.stringify(notices))
