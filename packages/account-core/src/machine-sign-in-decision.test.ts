import { describe, expect, test } from "bun:test"
import { decideMachineSignIn, type CredentialReadState } from "./machine-sign-in-decision"
import type { MachineDeviceState } from "./session"

const devices: readonly MachineDeviceState[] = [
  { kind: "absent" },
  { kind: "held", device: { id: "held-device", name: "Desktop" } },
  { kind: "unknown", reason: "timed_out" },
]

describe("single machine sign-in decider", () => {
  test("all credential x device-service states have one deterministic verdict", () => {
    const credentials: readonly CredentialReadState[] = ["usable", "missing", "unreadable", "locked"]
    const rows = credentials.flatMap((credential) =>
      devices.map((deviceService) => ({
        credential,
        deviceService,
        decision: decideMachineSignIn(
          credential,
          credential === "usable" ? { id: "cli-device", name: "CLI" } : undefined,
          deviceService,
        ),
      })),
    )
    expect(rows).toHaveLength(12)
    expect(rows.find((row) => row.credential === "usable" && row.deviceService.kind === "absent")?.decision).toEqual({
      kind: "signed_in",
      device: { id: "cli-device", name: "CLI" },
    })
    expect(rows.find((row) => row.credential === "missing" && row.deviceService.kind === "held")?.decision).toEqual({
      kind: "repairable",
      device: { id: "held-device", name: "Desktop" },
    })
    expect(
      rows.find((row) => row.credential === "unreadable" && row.deviceService.kind === "unknown")?.decision,
    ).toEqual({
      kind: "blocked",
      reason: "device_service_unknown",
    })
    expect(rows.find((row) => row.credential === "locked" && row.deviceService.kind === "held")?.decision).toEqual({
      kind: "blocked",
      reason: "credential_unreadable",
    })
  })
})
