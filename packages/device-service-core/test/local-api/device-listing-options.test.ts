import { describe, expect, test } from "bun:test"
import { validateRequest, validateResponse } from "../../src/local-api/validate.ts"

const row = {
  device: "dev-peer",
  label: "Workstation",
  kind: "desktop",
  platform: "linux",
  last_seen_ms: 1234,
  online: false,
}
const decode = (devices: readonly unknown[]) =>
  validateResponse({ id: "1", type: "response", ok: true, data: { devices } }, "devices.list")

describe("device and session listing options (#17090)", () => {
  test("explicit presence and own options survive validation without changing the default request", () => {
    for (const request of [
      { id: "1", type: "devices.list" },
      { id: "2", type: "devices.list", presence: true, own: true },
      { id: "3", type: "sessions.list", own: true, rows: 7 },
    ] as const) {
      expect(validateRequest(request)).toEqual({ ok: true, request })
    }
    for (const type of ["devices.list", "sessions.list"]) {
      expect(validateRequest({ id: "1", type, own: false }).ok).toBe(false)
    }
    expect(validateRequest({ id: "1", type: "devices.list", presence: "online" }).ok).toBe(false)
  })

  test("a sleeping peer remains offline and only a marked row is current", () => {
    const devices = [
      { ...row, device: "dev-self", online: true, presence: "online", current: true },
      { ...row, presence: "asleep" },
      { ...row, device: "dev-other", presence: "offline" },
      { ...row, device: "dev-legacy" },
    ] as const
    expect(decode(devices)).toEqual({ id: "1", ok: true, data: { devices } })
  })

  test("a malformed known field fails the response and an unrelated future field does not change a legacy row", () => {
    expect(() => decode([{ ...row, presence: "away" }])).toThrow("presence")
    expect(() => decode([{ ...row, current: "yes" }])).toThrow("current")
    expect(decode([{ ...row, future: "v2" }])).toEqual({ id: "1", ok: true, data: { devices: [row] } })
  })
})
