// Loaded by the REAL senpi engine (`senpi --mode rpc -e <this file>`): registers only the production memory
// component, so its startup claims the inherited memory-sync channel exactly as the shipped extension does.
import type { SenpiExtensionAPI } from "../../extension/types"
import type { BootstrapTimer, HostMemorySync } from "./desktop-sync/hostSelection"
import { createMemoryComponent } from "./index"
import { componentContext, loadedMemoryConfig, memorySettings } from "./memory.test-support"

const HOST_KEY = Symbol.for("omo.memory-sync.host-selection.v10")

export default function memoryEngineFixture(pi: SenpiExtensionAPI): void {
  // Every bootstrap bound runs on this clock and none fires on its own, so no case depends on runner speed (#16040);
  // the test expires the selection's bound, armed second: after the sidecar's load bound, before the claim's own, on an observed frame.
  const armed: (() => void)[] = []
  const bootstrapTimer: BootstrapTimer = {
    after: (_ms, fire) => {
      let live = true
      armed.push(() => live && fire())
      return () => {
        live = false
      }
    },
  }
  createMemoryComponent({
    memorySyncBootstrapTimer: bootstrapTimer,
    loadConfig: () => loadedMemoryConfig(memorySettings()),
    sweepTransientRuns: async () => ({ removedRuns: 0, removedIdentities: 0, promoted: 0, stranded: 0, kept: 0 }),
  }).register(pi, componentContext())
  pi.rpc?.handle?.("fixture.memory-sync.expire-selection-bound", async () => {
    armed[1]?.()
    return { armed: armed.length }
  })
  pi.rpc?.handle?.("fixture.memory-sync.selection", async () => {
    const host: HostMemorySync | undefined = Reflect.get(globalThis, HOST_KEY)
    if (host === undefined) return { kind: "absent" }
    const selection = await host.selection
    return selection.kind === "unavailable"
      ? { kind: selection.kind, reason: selection.reason }
      : { kind: selection.kind }
  })
}
