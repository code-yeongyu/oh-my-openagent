import { expect, test } from "bun:test"
import { decideMachineSignIn, type CredentialReadState } from "./machine-sign-in-decision"
import type { MachineDeviceState } from "./session"

const cli = { id: "cli-device", name: "CLI" }
const held = { id: "held-device", name: "Desktop" }
const devices: readonly MachineDeviceState[] = [
  { kind: "absent" },
  { kind: "held", device: held },
  { kind: "unknown", reason: "timed_out" },
]
const signedIn = { kind: "signed_in", device: cli }
const heldOnly = { kind: "held_by_device_service", device: held }
const unknown = { kind: "blocked", reason: "device_service_unknown" }
const blocked = { kind: "blocked", reason: "credential_unreadable" }
const rows = {
  usable: [signedIn, signedIn, signedIn],
  missing: [{ kind: "signed_out" }, heldOnly, unknown],
  unreadable: [blocked, heldOnly, unknown],
  locked: [blocked, blocked, blocked],
} satisfies Record<CredentialReadState, readonly unknown[]>

for (const credential of Object.keys(rows) as CredentialReadState[]) {
  test(`${credential} credential with absent, held and unreachable device service`, () => {
    expect(
      devices.map((state) => decideMachineSignIn(credential, credential === "usable" ? cli : undefined, state)),
    ).toEqual(rows[credential])
  })
}
