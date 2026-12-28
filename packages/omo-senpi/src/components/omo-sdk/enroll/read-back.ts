import { firstJson, linesOf } from "./events"
import { StepRefusal } from "./outcome"
import { ENABLE_IDLE, remoteCommand } from "./remote"
import type { TargetSession } from "./target-session"

/** How often read_back asks the target for its device service's state while it waits (#15631). */
export const TARGET_PROBE_MS = 15_000

// A stopped state of the caller's own device service in enroll's codes: read_back refuses at once instead of waiting out
// its deadline, because that service cannot see the new machine come online until the person acts on it.
export function stoppedRefusal(state: string, deviceId: string): StepRefusal {
  const details = { deviceId, state }
  if (state === "plan_required")
    return new StepRefusal(
      "relay_requires_paid_plan",
      "this account's plan has no relay, so this device cannot see the new machine come online",
      "upgrade the account's plan, then check the new device with devices.list",
      details,
    )
  if (state === "signed_out" || state === "sign_in_required")
    return new StepRefusal(
      "signed_out",
      "this device's device service is not signed in",
      "sign this device in to OmO, then enroll again",
      details,
    )
  if (state === "keychain_locked")
    return new StepRefusal(
      "credential_store_locked",
      "this device's device service cannot read its keychain",
      "unlock this device's keychain, then enroll again",
      details,
    )
  return new StepRefusal(
    "device_service_unavailable",
    "this device's device service is not running its connection",
    "check this device's device service (deviceService.status), then enroll again",
    details,
  )
}

// The target's states in which its device service will never come online without a person: its install failed (no
// identity adopted and no background enable still running, the install-service failure of omo-relay-daemon#1599 that a
// background enable hides), or the service is held closed by its own update record.
function targetFailure(lines: readonly string[]): string | undefined {
  const answer = firstJson(lines)
  if (typeof answer !== "object" || answer === null) return undefined
  const state: unknown = Reflect.get(answer, "state")
  const details: unknown = Reflect.get(answer, "details")
  const reason = typeof details === "object" && details !== null ? Reflect.get(details, "reason") : undefined
  const notInstalled = state === "not_installed" || reason === "service_not_installed"
  if (notInstalled) return lines.includes(ENABLE_IDLE) ? "not_installed" : undefined
  return state === "fail_closed" ? "fail_closed" : undefined
}

/**
 * Asks the target for its device service's state; a refusal when it reports a failure no wait can cure. A target that
 * cannot be asked, or an omo without `remote status --json`, answers nothing here and read_back waits as before.
 */
export async function probeTarget(session: TargetSession, deviceId: string): Promise<StepRefusal | undefined> {
  const answer = await session.target.exec(remoteCommand({ kind: "service_status", origin: session.api })).then(
    (result) => (result.timedOut ? undefined : targetFailure(linesOf(result.stdout))),
    () => undefined,
  )
  if (answer === undefined) return undefined
  return new StepRefusal(
    "target_device_service_install_failed",
    answer === "not_installed"
      ? "the target signed in but its device service install failed"
      : "the target's device service is held closed by its update record",
    answer === "not_installed"
      ? "run omo remote enable on the target to see why the install failed (a host without polkit refuses loginctl enable-linger), fix it, then enroll again"
      : "update omo on the target (omo update), then enroll again",
    { deviceId, state: answer },
  )
}
