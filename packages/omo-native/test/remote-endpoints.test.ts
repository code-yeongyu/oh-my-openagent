import { describe, expect, test } from "bun:test"
import { existsSync } from "node:fs"

import { connectDeviceService } from "../../device-service-core/src/index.ts"
import { startFakeOwner } from "../../device-service-core/test/local-api/conformance/fake-owner.ts"
import { defaultWorld } from "../../device-service-core/test/local-api/conformance/world.ts"
import { REMOTE_EXIT } from "../remote-cli"
import { owners, privateDir, run, useRemoteCliCleanup } from "./remote-cli-harness"

useRemoteCliCleanup()

describe("omo remote endpoints", () => {
  test("endpoints --json lists the service's registrations without requiring an account read", async () => {
    const owner = await startFakeOwner({ stateDir: privateDir(), world: defaultWorld() })
    owners.push(owner)
    const agentDir = privateDir()
    const service = await connectDeviceService({ version: "5.1.92", stateDir: owner.stateDir })
    try {
      await service.registerEndpoints(agentDir)

      const { code, out } = await run(["endpoints", "--json"], owner.stateDir)

      expect(code).toBe(REMOTE_EXIT.ok)
      expect(JSON.parse(out.join(""))).toEqual({ kind: "ok", value: [agentDir] })
    } finally {
      service.close()
    }
  })

  test("endpoints forget withdraws exactly one registered directory through the SDK", async () => {
    const owner = await startFakeOwner({ stateDir: privateDir(), world: defaultWorld() })
    owners.push(owner)
    const kept = privateDir()
    const removed = privateDir()
    const service = await connectDeviceService({ version: "5.1.92", stateDir: owner.stateDir })
    // This is the person's withdrawal. The public SDK reads live process markers,
    // including CI, which are present on the hosted runner and in agent-launched tests.
    const markers = ["PI_CODING_AGENT", "AI_AGENT", "CI"] as const
    const saved = markers.map((marker) => process.env[marker])
    try {
      for (const marker of markers) delete process.env[marker]
      for (const dir of [kept, removed]) await service.registerEndpoints(dir)

      const { code, out } = await run(["endpoints", "forget", removed, "--json"], owner.stateDir)

      expect(code).toBe(REMOTE_EXIT.ok)
      expect(JSON.parse(out.join(""))).toEqual({
        kind: "ok",
        value: { unregistered: true, agentDir: removed },
      })
      expect(await service.endpoints()).toEqual([kept])
      expect(existsSync(removed)).toBe(true)
    } finally {
      markers.forEach((marker, index) => {
        const value = saved[index]
        if (value === undefined) delete process.env[marker]
        else process.env[marker] = value
      })
      service.close()
    }
  })

  test("endpoints forget refuses withdrawal in a CI-marked session without unregistering", async () => {
    const owner = await startFakeOwner({ stateDir: privateDir(), world: defaultWorld() })
    owners.push(owner)
    const dir = privateDir()
    const service = await connectDeviceService({ version: "5.1.92", stateDir: owner.stateDir })
    const saved = process.env.CI
    try {
      process.env.CI = "true"
      await service.registerEndpoints(dir)

      const { code, out } = await run(["endpoints", "forget", dir, "--json"], owner.stateDir)

      expect(code).toBe(REMOTE_EXIT.failed)
      expect(JSON.parse(out.join(""))).toMatchObject({
        kind: "error",
        error: { code: "sender_not_allowed", details: { reason: "agent_session" } },
      })
      expect(owner.state.log.filter((type) => type === "endpoints.unregister")).toEqual([])
      expect(await service.endpoints()).toEqual([dir])
      expect(existsSync(dir)).toBe(true)
    } finally {
      if (saved === undefined) delete process.env.CI
      else process.env.CI = saved
      service.close()
    }
  })

  test.each([
    { args: ["endpoints", "forget"] },
    { args: ["endpoints", "forget", "/tmp/a", "extra"] },
    { args: ["endpoints", "--force"] },
    { args: ["endpoints", "--unknown"] },
  ])("invalid endpoint arguments %j change no registration", async ({ args }) => {
    const owner = await startFakeOwner({ stateDir: privateDir(), world: defaultWorld() })
    owners.push(owner)

    expect((await run(args, owner.stateDir)).code).toBe(REMOTE_EXIT.usage)
    expect(owner.state.log.filter((type) => type.startsWith("endpoints."))).toEqual([])
  })
})
