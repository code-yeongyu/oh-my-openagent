import { afterEach, describe, expect, test } from "bun:test"
import { chmodSync, mkdirSync, mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { connectDeviceService, SIGN_IN_REASON_MIN_SERVICE_VERSION, type DeviceService } from "../src/index.ts"
import { startFakeOwner, type FakeOwner } from "./local-api/conformance/fake-owner.ts"
import { defaultWorld } from "./local-api/conformance/world.ts"

// omo#15863 (version skew): status.get asks why the service wants a sign-in (`sign_in_reason: true`) only from a service
// at or above 0.1.31 (omo-relay-daemon #1031); an older service refuses the unknown field, so it gets today's request.

const owners: FakeOwner[] = []
const services: DeviceService[] = []
const dirs: string[] = []
afterEach(async () => {
  for (const service of services.splice(0)) service.close()
  for (const owner of owners.splice(0)) await owner.stop()
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true })
})

const serviceAt = async (version: string): Promise<{ owner: FakeOwner; service: DeviceService }> => {
  const dir = mkdtempSync(join(tmpdir(), "dss-"))
  chmodSync(dir, 0o700)
  dirs.push(dir)
  const stateDir = join(dir, "ds")
  mkdirSync(stateDir, { recursive: true, mode: 0o700 })
  const owner = await startFakeOwner({ stateDir, world: { ...defaultWorld(), service_version: version } })
  owners.push(owner)
  const service = await connectDeviceService({ version: "5.1.91", stateDir })
  services.push(service)
  return { owner, service }
}

describe("status.get sign_in_reason, gated on welcome.service_version", () => {
  test("the floor is the release that names the reason, 0.1.31", () => {
    expect(SIGN_IN_REASON_MIN_SERVICE_VERSION).toBe("0.1.31")
  })

  test.each(["0.1.31", "0.1.56", "1.0.0"])("a service at %s is asked for the reason", async (version) => {
    const { owner, service } = await serviceAt(version)
    await service.status()
    expect(owner.state.statusRequests.map((request) => request["sign_in_reason"])).toEqual([true])
  })

  test.each(["0.1.0", "0.1.30", "0.1.31-rc.1"])(
    "a service at %s gets today's status.get, with no sign_in_reason field",
    async (version) => {
      const { owner, service } = await serviceAt(version)
      await service.status()
      expect(owner.state.statusRequests).toHaveLength(1)
      expect(owner.state.statusRequests[0]).not.toHaveProperty("sign_in_reason")
    },
  )
})
