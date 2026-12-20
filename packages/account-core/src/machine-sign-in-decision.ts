import type { MachineDeviceState } from "./session"

/** The local credential read and the device-service read are one signed-in decision. */
export type CredentialReadState = "usable" | "missing" | "unreadable" | "locked"

export type MachineSignInDecision =
  | { readonly kind: "signed_in"; readonly device: { readonly id: string; readonly name: string } }
  | { readonly kind: "signed_out" }
  | { readonly kind: "held_by_device_service"; readonly device: { readonly id: string; readonly name: string } }
  | {
      readonly kind: "blocked"
      readonly reason: "credential_unreadable" | "device_service_unknown"
    }

/**
 * The single local truth table used by account show and login preflight.
 *
 * Only a missing credential and confirmed absence allow enrollment. A local device record
 * is not a usable session, and replacing it would create a different device and relay address.
 */
export function decideMachineSignIn(
  credential: CredentialReadState,
  credentialDevice: { readonly id: string; readonly name: string } | undefined,
  deviceService: MachineDeviceState,
): MachineSignInDecision {
  if (credential === "usable" && credentialDevice !== undefined) return { kind: "signed_in", device: credentialDevice }
  if (credential === "locked" || credential === "usable") return { kind: "blocked", reason: "credential_unreadable" }
  if (deviceService.kind === "unknown") return { kind: "blocked", reason: "device_service_unknown" }
  if (deviceService.kind === "held") return { kind: "held_by_device_service", device: deviceService.device }
  if (credential === "unreadable") return { kind: "blocked", reason: "credential_unreadable" }
  return { kind: "signed_out" }
}
