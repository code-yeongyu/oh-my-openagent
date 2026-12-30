import { describe, expect, it } from "bun:test"

import {
  bunshin,
  BunshinSessionError,
  connect,
  connectMachineHub,
  createRelayTransport,
  FanoutRun,
  pickTransport,
  relayStatus,
  RelayTransportError,
  SDK_VERSION,
} from "./bunshin-ts-sdk"
import { startFakeDeviceService } from "../../../../scripts/qa/bunshin-ts-fake-service"
import { typedHub } from "./bunshin-ts-typed-machine"
import {
  CapabilityUnavailableError,
  MachineNotFoundError,
  type StandaloneMachine,
  type StandaloneMachineHub,
} from "../../../../vendor/bunshin-ts/index.js"

// Public API contract: eval cells destructure these names from `${OMO_BUNSHIN_TS_SDK_ROOT}/sdk.js`.
describe("bunshin-ts eval SDK entry", () => {
  it("#given the SDK entry #when a cell destructures the documented names #then each is the live value, and the transport pick runs through it", async () => {
    for (const value of [
      connect,
      connectMachineHub,
      createRelayTransport,
      relayStatus,
      pickTransport,
      bunshin.listMachines,
      bunshin.fanout,
    ]) {
      expect(typeof value).toBe("function")
    }
    expect(RelayTransportError.prototype).toBeInstanceOf(Error)
    expect(FanoutRun.prototype).toBeDefined()
    expect(SDK_VERSION).toBe("dev")
    expect(createRelayTransport({ stateDir: "/nonexistent" }).kind).toBe("relay")
    const refused = await pickTransport({ BUNSHIN_TS_TRANSPORT: "hub" }).then(
      () => undefined,
      (error: unknown) => error,
    )
    expect(refused).toBeInstanceOf(BunshinSessionError)
  })

  it("#given a client from the public connect #when its machine calls run #then each reaches the real client", async () => {
    const service = await startFakeDeviceService()
    const client = await connect({ transport: createRelayTransport({ stateDir: service.stateDir }) })
    try {
      const aliases = (await client.listMachines()).map((machine) => machine.alias)
      expect(aliases).toContain("builder")
      expect((await client.getMachine("builder")).alias).toBe("builder")
      expect((await client.findMachine({ tag: "builder" })).alias).toBe("builder")
      expect(Array.isArray(await client.listTools("builder"))).toBe(true)
    } finally {
      await client.close()
      await service.stop()
    }
  })

  it("#given the re-vendored relay transport #when created through the SDK entry #then retryUnreachableMs is accepted and no artifact surface is left", () => {
    const transport = createRelayTransport({ stateDir: "/nonexistent", retryUnreachableMs: 1_000 })
    expect(transport.kind).toBe("relay")
    expect("uploadArtifact" in transport).toBe(false)
    expect("fetchArtifact" in transport).toBe(false)
  })

  it("#given a public hub operation #when an offline machine is missing shell #then the SDK keeps the offline typed error", async () => {
    const machine: StandaloneMachine = {
      id: "dev-1",
      alias: "studio",
      state: "offline",
      shell: async () => {
        throw new CapabilityUnavailableError("dev-1", "shell")
      },
      invoke: async () => {
        throw new CapabilityUnavailableError("dev-1", "shell")
      },
      withToken: () => machine,
    } as unknown as StandaloneMachine
    const rawHub = {
      getMachine: () => machine,
      invoke: async () => {
        throw new CapabilityUnavailableError("dev-1", "shell")
      },
      close: async () => {},
    } as unknown as StandaloneMachineHub
    const failure = await (typedHub(rawHub) as unknown as { invoke: (call: unknown) => Promise<unknown> })
      .invoke({ machineId: "dev-1", capability: "shell", args: { command: "true" } })
      .then(
        () => undefined,
        (error: unknown) => error,
      )

    expect(failure).toBeInstanceOf(BunshinSessionError)
    expect((failure as BunshinSessionError).code).toBe("device_offline")
    expect((failure as BunshinSessionError).next_action).toContain("nothing was sent")
  })

  it("#given a public hub operation #when an online machine is missing shell #then the SDK keeps unsupported", async () => {
    const machine: StandaloneMachine = {
      id: "dev-1",
      alias: "studio",
      state: "online",
      shell: async () => {
        throw new CapabilityUnavailableError("dev-1", "shell")
      },
      invoke: async () => {
        throw new CapabilityUnavailableError("dev-1", "shell")
      },
      withToken: () => machine,
    } as unknown as StandaloneMachine
    const rawHub = {
      getMachine: () => machine,
      invoke: async () => {
        throw new CapabilityUnavailableError("dev-1", "shell")
      },
      close: async () => {},
    } as unknown as StandaloneMachineHub
    const failure = await (typedHub(rawHub) as unknown as { invoke: (call: unknown) => Promise<unknown> })
      .invoke({ machineId: "dev-1", capability: "shell", args: { command: "true" } })
      .then(
        () => undefined,
        (error: unknown) => error,
      )

    expect(failure).toBeInstanceOf(BunshinSessionError)
    expect((failure as BunshinSessionError).code).toBe("unsupported")
  })

  it("#given an offline machine found through the public hub #when it is used #then its failure is typed", async () => {
    const machine = {
      id: "dev-1",
      alias: "studio",
      state: "offline",
      shell: async () => {
        throw new CapabilityUnavailableError("dev-1", "shell")
      },
      withToken: () => machine,
    } as unknown as StandaloneMachine
    const hub = typedHub({ findMachine: () => [machine] } as unknown as StandaloneMachineHub)
    const [found] = hub.findMachine({ alias: "studio" } as Parameters<StandaloneMachineHub["findMachine"]>[0])
    const failure = await found?.shell("true").then(
      () => undefined,
      (error: unknown) => error,
    )

    expect(failure).toBeInstanceOf(BunshinSessionError)
    expect((failure as BunshinSessionError).code).toBe("device_offline")
  })

  it("#given an unknown machine #when the public hub looks it up #then the SDK returns a typed not-found action", async () => {
    const rawHub = {
      getMachine: () => {
        throw new MachineNotFoundError("not-a-real-device")
      },
      close: async () => {},
    } as unknown as StandaloneMachineHub
    let failure: unknown
    try {
      typedHub(rawHub).getMachine("not-a-real-device")
    } catch (error) {
      failure = error
    }

    expect(failure).toBeInstanceOf(BunshinSessionError)
    expect((failure as BunshinSessionError).code).toBe("not_found")
    expect((failure as BunshinSessionError).next_action).toContain("bunshin.listMachines()")
  })
})
