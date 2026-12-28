import { afterEach, describe, expect, test } from "bun:test"
import { existsSync, mkdirSync, mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join, sep } from "node:path"
import { connectDeviceService, type DeviceService } from "@oh-my-opencode/device-service-core/device-service"
import { defaultWorld } from "../../../../../device-service-core/test/local-api/conformance/world"
import { cleanup, startOwner } from "../../../../../device-service-core/test/local-api/support"
import type { OmoSdk } from "../options"
import { testOmoSdk } from "../sdk-root.test-support"

const roots: string[] = []
const sdks: OmoSdk[] = []
const services: DeviceService[] = []
afterEach(async () => {
  for (const sdk of sdks.splice(0)) sdk.close()
  for (const service of services.splice(0)) service.close()
  await cleanup()
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true })
})

async function fixture(version = "0.1.54") {
  const root = mkdtempSync(join(tmpdir(), "oe-"))
  roots.push(root)
  const own = join(root, "own")
  const other = join(root, "profile")
  for (const dir of [own, other]) mkdirSync(dir, { mode: 0o700 })
  const owner = await startOwner({ ...defaultWorld(), service_version: version })
  const service = await connectDeviceService({ version: "5.1.92", stateDir: owner.stateDir })
  services.push(service)
  for (const dir of [own, other]) await service.registerEndpoints(dir)
  const sdk = testOmoSdk({
    env: { OMO_DEVICE_SERVICE_STATE_DIR: owner.stateDir },
    cwd: root,
    agentDir: own,
  })
  sdks.push(sdk)
  return { root, own, other, owner, service, sdk }
}

describe("SDK registered endpoint ownership", () => {
  test("#given registered directories #when listed #then the service's exact spellings are returned", async () => {
    const { own, other, sdk } = await fixture()

    expect(await sdk.deviceService.endpoints()).toEqual({ kind: "ok", value: [own, other].toSorted() })
  })

  test("#given a listed directory with a trailing separator #when withdrawn #then only that registration goes and its files stay", async () => {
    const { own, other, owner, service, sdk } = await fixture()

    const answer = await sdk.deviceService.unregisterEndpoint({ agentDir: `${other}${sep}` })

    expect(answer).toEqual({ kind: "ok", value: { unregistered: true, agentDir: other } })
    expect(await service.endpoints()).toEqual([own])
    expect(existsSync(other)).toBe(true)
    expect(owner.state.log.filter((type) => type === "endpoints.unregister")).toEqual(["endpoints.unregister"])
  })

  test("#given the current agent directory #when withdrawn without force #then nothing is withdrawn", async () => {
    const { own, other, owner, service, sdk } = await fixture()

    expect(await sdk.deviceService.unregisterEndpoint({ agentDir: own })).toMatchObject({
      kind: "error",
      error: { code: "invalid_arguments", details: { reason: "own_agent_dir" } },
    })
    expect(await service.endpoints()).toEqual([own, other].toSorted())
    expect(owner.state.log.filter((type) => type === "endpoints.unregister")).toEqual([])
  })

  test("#given the current agent directory #when explicitly forced #then its registration is withdrawn", async () => {
    const { own, other, service, sdk } = await fixture()

    expect(await sdk.deviceService.unregisterEndpoint({ agentDir: own, force: true })).toEqual({
      kind: "ok",
      value: { unregistered: true, agentDir: own },
    })
    expect(await service.endpoints()).toEqual([other])
    expect(existsSync(own)).toBe(true)
  })

  test("#given an unlisted directory #when withdrawn #then no unregister request is sent", async () => {
    const { root, owner, sdk } = await fixture()

    expect(await sdk.deviceService.unregisterEndpoint({ agentDir: join(root, "missing") })).toMatchObject({
      kind: "error",
      error: { code: "not_found" },
    })
    expect(owner.state.log.filter((type) => type === "endpoints.unregister")).toEqual([])
  })

  test("#given an older service #when endpoints are listed #then its refusal is code-only", async () => {
    const { sdk } = await fixture("0.1.34")

    expect(await sdk.deviceService.endpoints()).toMatchObject({
      kind: "error",
      error: { code: "device_service_unavailable", details: { local_api_code: "unknown_type" } },
    })
  })

  test("#given a session principal #when it withdraws a directory #then authority refuses before contacting the service", async () => {
    const { root, other, owner } = await fixture()
    const sdk = testOmoSdk({
      env: { OMO_DEVICE_SERVICE_STATE_DIR: owner.stateDir },
      cwd: root,
      principal: { kind: "session", session_id: "session-1" },
    })
    sdks.push(sdk)

    expect(await sdk.deviceService.unregisterEndpoint({ agentDir: other, force: true })).toMatchObject({
      kind: "error",
      error: { code: "sender_not_allowed" },
    })
    expect(owner.state.log.filter((type) => type === "endpoints.unregister" || type === "endpoints.list")).toEqual([])
  })
})
