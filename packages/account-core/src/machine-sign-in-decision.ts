import type { MachineDeviceState } from "./session"

/** The local credential read and the device-service read are one signed-in decision. */
export type CredentialReadState = "usable" | "missing" | "unreadable" | "locked"

export type MachineSignInDecision =
  | { readonly kind: "signed_in"; readonly device: { readonly id: string; readonly name: string } }
  | { readonly kind: "signed_out" }
  | { readonly kind: "repairable"; readonly device: { readonly id: string; readonly name: string } }
  | {
      readonly kind: "blocked"
      readonly reason: "credential_unreadable" | "device_service_unknown" | "device_service_held"
    }

/**
 * The single local truth table used by account show and login preflight.
 *
 * A usable CLI credential wins. A missing/unreadable credential is signed out unless the
 * device service is unknown (fail closed) or holds a device (repair that exact identity).
 * This function never authorizes replacement or consent.
 */
export function decideMachineSignIn(
  credential: CredentialReadState,
  credentialDevice: { readonly id: string; readonly name: string } | undefined,
  deviceService: MachineDeviceState,
): MachineSignInDecision {
  if (credential === "usable" && credentialDevice !== undefined) return { kind: "signed_in", device: credentialDevice }
  if (credential === "locked") return { kind: "blocked", reason: "credential_unreadable" }
  if (deviceService.kind === "unknown") return { kind: "blocked", reason: "device_service_unknown" }
  if (deviceService.kind === "held") return { kind: "repairable", device: deviceService.device }
  return { kind: "signed_out" }
}
