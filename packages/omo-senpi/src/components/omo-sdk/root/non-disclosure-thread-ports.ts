import { mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import type { GatewayStore } from "../../thread/gateway/store"
import type { RemoteThreadSurface } from "../../thread/remote/ports"
import type { ThreadHost } from "../../thread/tools"
import type { TableScenario } from "../../../../../../script/sdk-parity/expectation"
import { createRecorder } from "../../../../../../script/sdk-parity/fakes/recorder"
import { remotePort } from "../../../../../../script/sdk-parity/fakes/remote"
import { startFakeOwner } from "../../../../../device-service-core/test/local-api/conformance/fake-owner.ts"
import { defaultWorld } from "../../../../../device-service-core/test/local-api/conformance/world.ts"
import { CANARIES, failing, failingSync } from "./non-disclosure-canaries"
import { running, touches } from "./non-disclosure-recording"

const ROSTER_CANARY_FIELD = "token"
export async function rosterService(
  canary: string,
): Promise<{ readonly stateDir: string; readonly stop: () => Promise<void> }> {
  const stateDir = mkdtempSync(join(tmpdir(), "la-"))
  const world = defaultWorld()
  const owner = await startFakeOwner({
    stateDir,
    world: {
      ...world,
      devices: world.devices.map((device) => ({ ...device, [ROSTER_CANARY_FIELD]: canary })),
    } as never,
    // The device service is reached through its state dir, not a port object: its roster request is the call's touch.
    onRequest: (type) => {
      if ((type === "devices.list" || type === "endpoints.list") && running !== undefined)
        touches.push({ key: running, port: `deviceService.${type}` })
    },
  })
  return {
    stateDir,
    stop: async () => {
      await owner.stop()
      rmSync(stateDir, { recursive: true, force: true })
    },
  }
}
export function canaryHost(fault: boolean): ThreadHost {
  const reject = failing(CANARIES.socketSecret)
  return {
    socket: `/tmp/${CANARIES.socketSecret}.sock`,
    listSessions: fault ? reject : async () => [],
    listView: fault ? reject : async () => ({ sessions: [], hosts: [], disk: [] }),
    capabilities: fault ? reject : async () => [],
    openSession: reject,
    getMessages: reject,
    getState: reject,
    prompt: reject,
    interrupt: reject,
    setSessionName: reject,
    setModel: reject,
    getAvailableModels: reject,
    setThinkingLevel: reject,
    getAvailableThinkingLevels: reject,
    gateway: { wake: async () => ({ admitted: [] }), releaseSession: reject },
  }
}

export function faultingStore(): GatewayStore {
  const fails = failing(CANARIES.socketSecret)
  return new Proxy({} as GatewayStore, {
    get: (_target, name) => (name === "dispose" ? async () => undefined : name === "then" ? undefined : fails),
  })
}
// A remote surface whose every operation fails (or, healthy, answers nothing), at any depth; closing it is quiet.
export function fakeRemote(fault: boolean): unknown {
  const node = (): unknown =>
    new Proxy(function () {}, {
      get: (_target, name) =>
        name === "then"
          ? undefined
          : name === "close"
            ? async () => undefined
            : name === "permissionPreset"
              ? fault
                ? failingSync(CANARIES.socketSecret)
                : () => undefined
              : node(),
      apply: () => (fault ? failing(CANARIES.socketSecret)() : Promise.resolve(undefined)),
    })
  return node()
}

// Healthy, the remote answers as the real one does from the scenario drivers' fake (a device listing other threads), so
// a thread the caller names that no device lists reaches the core's not-found answer.
export function listingRemote(): RemoteThreadSurface {
  const scenario = { id: "scan/listing", row: "threads.list", kind: "effect", input: {}, expect: [] } as TableScenario
  return remotePort(createRecorder(scenario)).remote
}
