import { describe, expect, it } from "bun:test"

import {
  CapabilityUnavailableError,
  MachineNotFoundError,
  type BunshinClient,
  type StandaloneMachine,
} from "../../../../vendor/bunshin-ts/index.js"

import { createLazyBunshinClient } from "./bunshin-ts-default-client"
import { BunshinSessionError } from "./bunshin-ts-pick-transport"

const DEVICE = "studio"

// The hub refuses an op before sending it when the route lists no capability for it. An offline device's direct
// route lists none, so the hub's refusal there means "offline", not "this device cannot do that" (daemon#1171).
function machineIn(state: "online" | "offline"): StandaloneMachine {
  return {
    id: "dev-1",
    alias: DEVICE,
    state,
    shell: async () => {
      throw new CapabilityUnavailableError("dev-1", "shell")
    },
    withToken: () => machineIn(state),
  } as unknown as StandaloneMachine
}

function clientWith(getMachine: () => Promise<StandaloneMachine>): BunshinClient {
  return createLazyBunshinClient(async () => ({ getMachine, close: async () => {} }) as unknown as BunshinClient)
}

async function rejectionOf(run: () => Promise<unknown>): Promise<BunshinSessionError> {
  const caught: unknown = await run().then(
    () => undefined,
    (error: unknown) => error,
  )
  expect(caught).toBeInstanceOf(BunshinSessionError)
  return caught as BunshinSessionError
}

describe("a device op the hub refuses for want of a capability", () => {
  it("#given the device is offline #when shell runs #then it fails as device_offline, saying nothing was sent", async () => {
    const client = clientWith(async () => machineIn("offline"))
    const failure = await rejectionOf(async () => (await client.getMachine(DEVICE)).shell("true"))

    expect(failure.code).toBe("device_offline")
    expect(failure.next_action).toContain("nothing was sent")
    expect(failure.next_action).toContain(DEVICE)
  })

  it("#given the device is online #when shell runs #then it stays unsupported", async () => {
    const client = clientWith(async () => machineIn("online"))
    const failure = await rejectionOf(async () => (await client.getMachine(DEVICE)).shell("true"))

    expect(failure.code).toBe("unsupported")
  })
})

describe("a device id no listing knows", () => {
  it("#given an unknown device #when it is looked up #then it fails as not_found, pointing at listMachines", async () => {
    const client = clientWith(async () => {
      throw new MachineNotFoundError("nowhere")
    })
    const failure = await rejectionOf(() => client.getMachine("nowhere"))

    expect(failure.code).toBe("not_found")
    expect(failure.next_action).toContain("bunshin.listMachines()")
  })
})
