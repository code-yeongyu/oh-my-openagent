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
    try {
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
