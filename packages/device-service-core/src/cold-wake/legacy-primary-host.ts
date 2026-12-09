import { existsSync } from "node:fs"

import { plistPath } from "./darwin.ts"
import { type ColdWakeHost, removeIfPresent } from "./host.ts"

/**
 * The LaunchAgent an older omo installed: KeepAlive around `omo host ensure`, which kept respawning helpers such as
 * `~/.omo/hand/hand-register.js` and could install that omo's older device service pin (omo#13114). No current omo
 * installs it; every current omo retires it.
 */
export const LEGACY_PRIMARY_HOST_LABEL = "ai.omo.primary-host"

export type LegacyAgentOutcome =
  | { readonly kind: "retired" | "absent" | "unsupported" }
  | { readonly kind: "failed"; readonly step: string; readonly detail: string }

/**
 * Unloads and removes the legacy `ai.omo.primary-host` agent, and only that label, on macOS. Idempotent: with no such
 * job loaded and no plist it changes nothing. A bootout that leaves the job loaded keeps the plist, so the next run tries
 * again.
 */
export async function retireLegacyPrimaryHost(host: ColdWakeHost): Promise<LegacyAgentOutcome> {
  if (host.platform !== "darwin") return { kind: "unsupported" }
  const job = `gui/${host.uid}/${LEGACY_PRIMARY_HOST_LABEL}`
  const plist = plistPath(host.home, LEGACY_PRIMARY_HOST_LABEL)
  const loaded = (await host.run(["launchctl", "print", job])).exitCode === 0
  if (!loaded && !existsSync(plist)) return { kind: "absent" }
  if (loaded) {
    const bootout = await host.run(["launchctl", "bootout", job])
    if (bootout.exitCode !== 0 && (await host.run(["launchctl", "print", job])).exitCode === 0)
      return { kind: "failed", step: "legacy_bootout", detail: bootout.output.trim().split(/\r?\n/)[0] ?? "" }
  }
  removeIfPresent(plist)
  return { kind: "retired" }
}
