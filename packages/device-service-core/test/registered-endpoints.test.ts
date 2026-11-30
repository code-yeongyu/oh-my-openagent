import { afterEach, describe, expect, test } from "bun:test"
import { chmodSync, mkdirSync, mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { connectDeviceService, type DeviceService, LocalApiError } from "../src/index.ts"
import { type FakeOwner, startFakeOwner } from "./local-api/conformance/fake-owner.ts"
import { defaultWorld } from "./local-api/conformance/world.ts"

// omo#15665: the registered agent dirs (endpoints.list, relay daemon 0.1.35) and the withdrawal of one
// (endpoints.unregister), on the conformance owner.

const owners: FakeOwner[] = []
const services: DeviceService[] = []
const dirs: string[] = []
afterEach(async () => {
  for (const service of services.splice(0)) service.close()
  for (const owner of owners.splice(0)) await owner.stop()
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true })
})

const serviceAt = async (version: string): Promise<{ owner: FakeOwner; service: DeviceService }> => {
  const dir = mkdtempSync(join(tmpdir(), "dse-"))
  chmodSync(dir, 0o700)
  dirs.push(dir)
  const stateDir = join(dir, "ds")
  mkdirSync(stateDir, { recursive: true, mode: 0o700 })
  const owner = await startFakeOwner({ stateDir, world: { ...defaultWorld(), service_version: version } })
  owners.push(owner)
  const service = await connectDeviceService({ version: "5.1.60", stateDir })
  services.push(service)
  return { owner, service }
}

const MINE = "/home/user/.omo/agent"
const PROFILE = "/tmp/app-profile/agent"
const WORK = "/home/user/work/agent"

describe("registered agent dirs", () => {
  test("endpoints() answers every registered agent dir, sorted", async () => {
    const { service } = await serviceAt("0.1.54")
    for (const dir of [WORK, PROFILE, MINE]) await service.registerEndpoints(dir)
    expect(await service.endpoints()).toEqual([MINE, WORK, PROFILE].toSorted())
  })

  test("unregisterEndpoints withdraws exactly that dir and leaves the others listed", async () => {
    const { owner, service } = await serviceAt("0.1.54")
    for (const dir of [MINE, PROFILE, WORK]) await service.registerEndpoints(dir)
    await service.unregisterEndpoints(PROFILE)
    expect(await service.endpoints()).toEqual([MINE, WORK])
    expect(owner.state.log.filter((type) => type.startsWith("endpoints."))).toEqual([
      "endpoints.register",
      "endpoints.register",
      "endpoints.register",
      "endpoints.unregister",
      "endpoints.list",
    ])
  })

  test("a service older than 0.1.35 answers unknown_type: the typed error surfaces once, never retried", async () => {
    const { owner, service } = await serviceAt("0.1.34")
    const failure = await service.endpoints().catch((error: unknown) => error)
    expect(failure).toBeInstanceOf(LocalApiError)
    expect(failure instanceof LocalApiError ? failure.code : undefined).toBe("unknown_type")
    expect(owner.state.log.filter((type) => type === "endpoints.list")).toEqual(["endpoints.list"])
  })
})
